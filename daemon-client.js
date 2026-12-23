import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createConnection } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import { mkdir } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { channel, disconnected, protocol, readOwner, scopeFor, version } from './daemon-channel.js'
import { launchEnvironment, resolveRuntime, standaloneEnv } from './daemon-runtime.js'

const daemon = fileURLToPath(new URL('./runner-daemon.js', import.meta.url))

function exists(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

async function launch(scope, files, runtime, env, previousId, isClosed) {
  await mkdir(dirname(files[0]), { recursive: true })
  const child = spawn(runtime.node, [daemon, ...files, runtime.pwsh], {
    detached: true, windowsHide: true, stdio: 'ignore', cwd: tmpdir(),
    env: { ...standaloneEnv(env, runtime.node), NODE_OPTIONS: '' },
  })
  let failure
  child.on('error', error => { failure = error })
  child.unref()
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    if (isClosed?.()) throw new Error('插件正在关闭')
    if (failure) throw failure
    const owner = await readOwner(scope)
    if (owner && owner.instanceId !== previousId && exists(owner.pid)) return owner
    if (child.exitCode !== null && child.exitCode !== 2) {
      throw new Error('无法启动后台，请检查 PowerShell 7 及本机配置目录权限。')
    }
    await delay(80)
  }
  throw new Error('后台启动超时，请检查 PowerShell 7 和配置目录权限。')
}

export function createDaemonClient({ local, storeFile, settingsFile, timingsFile, settingsStore, env = process.env,
  pluginVersion = version, protocolVersion = protocol, detect = resolveRuntime }) {
  const files = [storeFile, settingsFile, timingsFile].map(file => resolve(file))
  const scope = scopeFor(storeFile)
  const callbacks = new Map()
  let peer, peerProtocol, connecting, owner, detection, nodePath, fallback, upgrade, closed, lost, keepRunning
  let snapshot = { list: [], summaries: [] }
  let generation = 0
  let status = { mode: 'ready' }

  function setMode(mode, message) {
    status = { mode, message, keepRunning, node: detection?.node, version: detection?.version }
  }

  async function connect(start) {
    if (closed) throw new Error('插件正在关闭')
    const { defaults } = await settingsStore.load()
    keepRunning = defaults.keepRunningOnExit === true
    if (!detection || nodePath !== defaults.nodePath) {
      nodePath = defaults.nodePath
      detection = await detect(nodePath, env)
    }
    if (fallback && local.busy()) return
    if (peer?.socket.destroyed) { peer = null; peerProtocol = null }
    if (peer && upgrade && !snapshot.busy && detection.node) {
      const retiring = peer
      if (await retiring.call('retire')) {
        retiring.socket.destroy()
        peer = null
        peerProtocol = null
        for (let i = 0; i < 50 && exists(owner.pid); i++) await delay(40)
        if ((await readOwner(scope))?.instanceId === owner.instanceId) throw new Error(disconnected)
        owner = null
        upgrade = false
        lost = false
        snapshot = { list: [], summaries: [] }
      }
    }
    if (peer) {
      if (!upgrade) setMode('background')
      return
    }
    const previous = await readOwner(scope)
    if (!previous && (lost || snapshot.busy) && owner && exists(owner.pid)) throw new Error(disconnected)
    owner = previous
    let connection
    if (owner && exists(owner.pid)) {
      try {
        connection = await openChannel(owner)
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        if ((await readOwner(scope))?.instanceId !== owner.instanceId) throw new Error(disconnected)
      }
    }
    if (!connection) {
      if (lost && snapshot.busy) throw new Error('后台已中断，无法确认原服务状态，请核实后重新打开 DSH。')
      owner = null
      fallback = !detection.node
      setMode(fallback ? 'local' : 'ready', detection.message)
      if (fallback || !start) return
      owner = await launch(scope, files, detection, env, previous?.instanceId, () => closed)
      connection = await openChannel(owner)
    }
    fallback = false
    const { socket } = connection
    socket.once('close', () => {
      if (connection !== peer) return
      peer = null
      peerProtocol = null
      lost = true
      setMode('reconnecting', disconnected)
    })
    try {
      const info = await connection.call('hello', { protocol: protocolVersion, settingsFile: files[1], timingsFile: files[2] })
      if (closed || socket.destroyed) throw new Error(disconnected)
      peer = connection
      peerProtocol = info.protocol
      lost = false
      upgrade = info.protocol !== protocolVersion || info.version.localeCompare(pluginVersion, 'en', { numeric: true }) < 0
      snapshot.busy = info.busy
      if (upgrade && !info.busy && detection.node) return connect(start)
      if (info.protocol === protocolVersion) await connection.call('preferences', { keepRunningOnExit: keepRunning })
      setMode(upgrade ? 'upgrade' : 'background', info.protocol !== protocolVersion
        ? '后台协议已更新，仅可查看和停止旧实例。'
        : upgrade ? '所有任务完成后自动切换新版后台。' : '')
    } catch (error) {
      socket.destroy()
      throw error
    }
  }

  async function openChannel(instance) {
    const connection = channel(createConnection(scope.pipe), instance, false, async (method, data) => {
      const entry = callbacks.get(data.id)
      if (method !== 'detach' || !entry || entry.runId !== data.runId) throw new Error('重启请求已失效')
      entry.signal?.throwIfAborted()
      await entry.detach()
      entry.signal?.throwIfAborted()
    })
    await connection.ready
    return connection
  }

  async function ensure(start = false) {
    if (connecting) {
      await connecting
      if (!start || peer || fallback) return
    }
    connecting ??= connect(start).finally(() => { connecting = null })
    await connecting
  }

  async function refresh(directory) {
    try {
      await ensure()
      if (!peer) return
      const current = peer
      const revision = ++generation
      const result = await current.call('state')
      if (revision === generation && peer === current) snapshot = result
      if (directory) {
        const pages = await logPages(directory, '', '', true)
        for (const item of result.list) {
          if (item.directory !== directory) continue
          const page = item.target === 'frontend' ? pages?.front : pages?.main
          const index = snapshot.list.findIndex(row => row.runId === item.runId)
          if (page && index >= 0) Object.assign(snapshot.summaries[index], page)
        }
      }
    } catch (error) {
      setMode('reconnecting', error.message)
      throw error
    }
  }

  function find(directory, target) {
    return snapshot.list.findIndex(item => item.directory === directory && item.target === target)
  }

  function read(directory, frontend, includeLogs, cursor) {
    const fn = frontend ? 'statusFrontend' : 'status'
    const index = fallback ? -1 : find(directory, frontend ? 'frontend' : 'backend')
    const position = index < 0 && !frontend && !fallback
      ? snapshot.list.findIndex(item => item.directory === directory && item.framework === 'frontend' && item.standalone)
      : index
    if (position < 0) return local[fn](directory, includeLogs, cursor)
    const { logs, logKeep, logCursor, ...summary } = snapshot.summaries[position]
    return includeLogs ? { ...summary, logs: logs || [], ...(logCursor ? { logKeep, logCursor } : {}) } : summary
  }

  async function logPages(directory, cursor, frontCursor, front) {
    if (fallback || !snapshot.list.some(item => item.directory === directory)) return null
    if (!peer) throw new Error(disconnected)
    return peer.call('logs', { directory, cursor, frontCursor, front })
  }

  async function action(method, app, opts = {}) {
    const project = typeof app === 'string' ? null : app
    const directory = project?.directory ?? app
    const standalone = snapshot.list.some(item => item.directory === directory && item.standalone)
    const target = project?.framework === 'frontend' || standalone || method.includes('Frontend') || opts.target === 'frontend'
      ? 'frontend' : 'backend'
    const runId = snapshot.list[find(directory, target)]?.runId ?? null
    const { signal, beforeStop, ...options } = opts
    const starting = ['start', 'startFrontend', 'installFrontendDeps', 'hotCompile'].includes(method)
    await ensure(starting)
    if (closed) throw new Error('插件正在关闭')
    signal?.throwIfAborted()
    if (fallback) {
      if (method === 'clearLogs') return local.clearLogs(directory, target)
      if (method === 'appendStartupLog') return local.appendStartupLog(directory, opts.text)
      return local[method](app, opts)
    }
    if (!peer) {
      if (runId) throw new Error(disconnected)
      if (method === 'restart' || method === 'restartFrontend') {
        if (lost) throw new Error(disconnected)
        throw new Error(method === 'restartFrontend' ? '请先启动前端' : '请先启动项目')
      }
      return local.status(directory)
    }
    const current = peer
    const id = randomUUID()
    const request = { method, project, options, directory, target, runId, detach: !!beforeStop, text: opts.text }
    if (project) {
      const { effective, resolved, settings } = await settingsStore.inspect()
      request.environment = { effective, resolved: { f10: { gradleLauncher: { source: resolved.f10?.gradleLauncher?.source } } },
        settings: { f9: { jrebelJar: settings.f9?.jrebelJar } } }
      request.baseEnv = launchEnvironment(env, detection.node)
    }
    signal?.throwIfAborted()
    if (closed || current !== peer) throw new Error(disconnected)
    if (beforeStop) callbacks.set(id, { runId, detach: beforeStop, signal })
    const cancel = () => void current.call('cancel', { id }).catch(() => {})
    signal?.addEventListener('abort', cancel, { once: true })
    try {
      await current.call('action', request, 0, id)
    } finally {
      callbacks.delete(id)
      signal?.removeEventListener('abort', cancel)
    }
    if (closed || method === 'appendStartupLog') return
    await refresh(directory)
    return read(directory, target === 'frontend', true)
  }

  return {
    refresh, logPages, background: () => status,
    list: () => fallback ? local.list() : snapshot.list.map(item => ({ ...item })),
    status: (dir, logs, cursor) => read(dir, false, logs, cursor),
    statusFrontend: (dir, logs, cursor) => read(dir, true, logs, cursor),
    portInUse: local.portInUse,
    clearLogs: (dir, target) => action('clearLogs', dir, { target }),
    appendStartupLog(dir, text) { void action('appendStartupLog', dir, { text }).catch(() => {}) },
    ...Object.fromEntries(['start', 'startFrontend', 'restart', 'restartFrontend', 'hotCompile',
      'installFrontendDeps', 'stop', 'stopFrontend'].map(method => [method, (...args) => action(method, ...args)])),
    async settingsChanged() {
      const { defaults } = await settingsStore.load()
      keepRunning = defaults.keepRunningOnExit === true
      status.keepRunning = keepRunning
      detection = null
      const current = peer
      if (current && peerProtocol === protocolVersion) {
        try {
          await current.call('preferences', { keepRunningOnExit: keepRunning })
        } catch (error) {
          if (!current.socket.destroyed) throw error
          // Reconnecting will send the latest saved preferences.
        }
      }
    },
    async dispose() {
      closed = true
      peer?.socket.destroy()
      if (fallback) await local.dispose()
    },
  }
}
