import { execFile } from 'node:child_process'
import os from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const PORT_CACHE_TTL_MS = 2500

async function defaultExecFile(command, args, options = {}) {
  return execFileAsync(command, args, {
    windowsHide: true,
    timeout: options.timeout ?? 4000,
    maxBuffer: 2 * 1024 * 1024,
    encoding: 'utf8',
    ...options,
  })
}

export function parseNetstatListening(stdout) {
  const byPort = new Map()
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !/^TCP\b/i.test(line)) continue
    const parts = line.split(/\s+/)
    // Format: TCP  <localAddr>:<port>  <foreignAddr>:<port>  LISTENING  <pid>
    if (parts.length < 5) continue
    const state = parts[3].toUpperCase()
    if (state !== 'LISTENING') continue
    const localAddr = parts[1]
    const pid = Number(parts[4])
    const colonIdx = localAddr.lastIndexOf(':')
    if (colonIdx < 0 || !Number.isInteger(pid) || pid <= 0) continue
    const port = Number(localAddr.slice(colonIdx + 1))
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue
    if (!byPort.has(port)) byPort.set(port, [])
    const list = byPort.get(port)
    if (!list.some(item => item.pid === pid)) {
      list.push({ port, pid, address: localAddr.slice(0, colonIdx) })
    }
  }
  return byPort
}

export function parseTasklistCsv(stdout) {
  const pidMap = new Map()
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line) continue
    const cols = []
    let cur = ''
    let inQuote = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (ch === '"') {
        if (inQuote && line[i + 1] === '"') {
          cur += '"'
          i++
        } else {
          inQuote = !inQuote
        }
      } else if (ch === ',' && !inQuote) {
        cols.push(cur)
        cur = ''
      } else {
        cur += ch
      }
    }
    cols.push(cur)
    if (cols.length >= 2) {
      const pid = Number(cols[1].trim())
      const name = cols[0].trim()
      if (Number.isInteger(pid) && pid > 0 && name) {
        pidMap.set(pid, name)
      }
    }
  }
  return pidMap
}

function readCpuTotals(cpus) {
  let idle = 0
  let total = 0
  for (const cpu of cpus || []) {
    const t = cpu.times || {}
    const cpuIdle = Number(t.idle) || 0
    const cpuTotal = cpuIdle + (Number(t.user) || 0) + (Number(t.nice) || 0) + (Number(t.sys) || 0) + (Number(t.irq) || 0)
    idle += cpuIdle
    total += cpuTotal
  }
  return { idle, total }
}

export function buildPortInventory(projects = [], activeRuns = [], listeningMap = new Map(), pidNames = new Map(), extraPorts = []) {
  const managedPortMap = new Map()
  for (const run of activeRuns || []) {
    if (!run?.active) continue
    if (run.port) {
      managedPortMap.set(Number(run.port), {
        port: Number(run.port),
        role: run.target === 'frontend' ? 'frontend' : 'backend',
        projectDirectory: run.directory,
        projectName: run.name || run.displayName || '',
        framework: run.framework || 'f10',
        status: run.status || 'running',
      })
    }
    if (run.debug && run.debugPort) {
      managedPortMap.set(Number(run.debugPort), {
        port: Number(run.debugPort),
        role: 'debug',
        projectDirectory: run.directory,
        projectName: run.name || run.displayName || '',
        framework: run.framework || 'f10',
        status: run.status || 'running',
      })
    }
  }

  const byPort = new Map()
  const registerPort = (port, meta) => {
    const num = Number(port)
    if (!Number.isInteger(num) || num < 1 || num > 65535) return
    if (!byPort.has(num)) {
      byPort.set(num, {
        port: num,
        role: meta.role,
        projectDirectory: meta.projectDirectory,
        projectName: meta.projectName,
        framework: meta.framework,
        sharedCount: 1,
      })
      return
    }
    const existing = byPort.get(num)
    if (meta.prefer) {
      existing.role = meta.role
      existing.projectDirectory = meta.projectDirectory
      existing.projectName = meta.projectName
      existing.framework = meta.framework
    }
    if (existing.projectDirectory !== meta.projectDirectory) {
      existing.sharedCount++
    }
  }

  for (const [port, m] of managedPortMap.entries()) {
    registerPort(port, { ...m, prefer: true })
  }

  for (const proj of projects || []) {
    if (!proj) continue
    if (proj.port) {
      registerPort(proj.port, {
        role: proj.framework === 'frontend' ? 'frontend' : 'backend',
        projectDirectory: proj.directory,
        projectName: proj.name || proj.displayName || '',
        framework: proj.framework || 'f10',
      })
    }
    if (proj.framework !== 'frontend' && proj.frontend?.port) {
      registerPort(proj.frontend.port, {
        role: 'frontend',
        projectDirectory: proj.directory,
        projectName: proj.frontend.name || `${proj.name} 前端`,
        framework: 'frontend',
      })
    }
  }

  for (const extra of extraPorts || []) {
    if (extra && Number.isInteger(Number(extra.port))) {
      registerPort(extra.port, {
        role: extra.role || 'debug',
        projectDirectory: extra.projectDirectory || '',
        projectName: extra.projectName || '',
        framework: extra.framework || 'f10',
      })
    }
  }

  const ports = []
  let conflictCount = 0
  let managedCount = 0
  let idleCount = 0

  for (const entry of [...byPort.values()].sort((a, b) => a.port - b.port)) {
    const managed = managedPortMap.get(entry.port)
    if (managed) {
      managedCount++
      ports.push({
        ...entry,
        state: managed.role === 'debug' ? 'managed_debug' : 'managed',
        managedStatus: managed.status,
        conflictPid: null,
        conflictProcess: null,
      })
      continue
    }
    const listeners = listeningMap.get(entry.port)
    if (listeners && listeners.length > 0) {
      const first = listeners[0]
      conflictCount++
      ports.push({
        ...entry,
        state: 'conflict',
        managedStatus: null,
        conflictPid: first.pid,
        conflictProcess: pidNames.get(first.pid) || `PID ${first.pid}`,
      })
      continue
    }
    idleCount++
    ports.push({
      ...entry,
      state: 'idle',
      managedStatus: null,
      conflictPid: null,
      conflictProcess: null,
    })
  }

  return {
    ports,
    summary: {
      total: ports.length,
      conflictCount,
      managedCount,
      idleCount,
    },
    scannedAt: new Date().toISOString(),
  }
}

export function createSystemMonitor({ execFileFn = defaultExecFile, osModule = os, platform = process.platform, metricsWindowMs = 1500 } = {}) {
  let prevCpu = readCpuTotals(osModule.cpus())
  let lastCpuPercent = prevCpu.total > 0 ? Math.max(0, Math.min(100, Math.round((1 - prevCpu.idle / prevCpu.total) * 100))) : 0
  let lastMetrics = null
  let lastMetricsAt = 0
  let portScanCache = { at: 0, key: '', value: null }
  let pendingScan = null

  function sampleMetrics({ force = false } = {}) {
    const now = Date.now()
    if (!force && lastMetrics && now - lastMetricsAt < metricsWindowMs) {
      return lastMetrics
    }
    const cpus = osModule.cpus()
    const current = readCpuTotals(cpus)
    const totalDelta = current.total - prevCpu.total
    const idleDelta = current.idle - prevCpu.idle
    if (totalDelta > 0) {
      lastCpuPercent = Math.max(0, Math.min(100, Math.round((1 - idleDelta / totalDelta) * 100)))
      prevCpu = current
    }
    const memTotalBytes = Math.max(1, Number(osModule.totalmem()) || 1)
    const memFreeBytes = Math.max(0, Number(osModule.freemem()) || 0)
    const memUsedBytes = Math.max(0, memTotalBytes - memFreeBytes)
    const memPercent = Math.max(0, Math.min(100, Math.round((memUsedBytes / memTotalBytes) * 100)))
    lastMetrics = {
      cpuPercent: lastCpuPercent,
      cpuCores: Array.isArray(cpus) ? cpus.length : 1,
      memTotalBytes,
      memFreeBytes,
      memUsedBytes,
      memPercent,
      sampledAt: new Date(now).toISOString(),
    }
    lastMetricsAt = now
    return lastMetrics
  }

  async function readListeningAndProcesses(targetPorts = null) {
    if (platform !== 'win32') {
      return { listeningMap: new Map(), pidNames: new Map() }
    }
    const netRes = await execFileFn('netstat.exe', ['-ano', '-p', 'TCP'])
    const listeningMap = parseNetstatListening(netRes?.stdout)
    const pidNames = new Map()
    const targetPids = new Set()
    const filterSet = targetPorts ? new Set(targetPorts) : null
    for (const [port, list] of listeningMap.entries()) {
      if (filterSet && !filterSet.has(port)) continue
      for (const item of list) targetPids.add(item.pid)
    }
    if (targetPids.size > 0 && targetPids.size <= 6) {
      await Promise.all([...targetPids].map(async pid => {
        const res = await execFileFn('tasklist.exe', ['/FO', 'CSV', '/NH', '/FI', `PID eq ${pid}`]).catch(() => ({ stdout: '' }))
        for (const [parsedPid, name] of parseTasklistCsv(res?.stdout).entries()) {
          pidNames.set(parsedPid, name)
        }
      }))
    } else if (targetPids.size > 0) {
      const taskRes = await execFileFn('tasklist.exe', ['/FO', 'CSV', '/NH']).catch(() => ({ stdout: '' }))
      for (const [pid, name] of parseTasklistCsv(taskRes?.stdout).entries()) {
        pidNames.set(pid, name)
      }
    }
    return { listeningMap, pidNames }
  }

  async function scanPorts({ projects = [], activeRuns = [], extraPorts = [], force = false } = {}) {
    const cacheKey = JSON.stringify([
      projects.map(p => `${p.directory}:${p.port}:${p.frontend?.port || ''}`),
      activeRuns.filter(r => r.active).map(r => `${r.directory}:${r.port}:${r.debugPort || ''}:${r.status}`),
      extraPorts.map(e => `${e.port}:${e.projectDirectory || ''}`),
    ])
    const now = Date.now()
    if (!force && portScanCache.value && portScanCache.key === cacheKey && now - portScanCache.at < PORT_CACHE_TTL_MS) {
      return portScanCache.value
    }
    const targetPorts = []
    for (const p of projects || []) {
      if (p?.port) targetPorts.push(Number(p.port))
      if (p?.framework !== 'frontend' && p?.frontend?.port) targetPorts.push(Number(p.frontend.port))
    }
    for (const r of activeRuns || []) {
      if (!r?.active) continue
      if (r.port) targetPorts.push(Number(r.port))
      if (r.debug && r.debugPort) targetPorts.push(Number(r.debugPort))
    }
    for (const e of extraPorts || []) {
      if (e?.port) targetPorts.push(Number(e.port))
    }
    if (!pendingScan) {
      pendingScan = readListeningAndProcesses(targetPorts)
        .catch(() => ({ listeningMap: new Map(), pidNames: new Map() }))
        .finally(() => { pendingScan = null })
    }
    const { listeningMap, pidNames } = await pendingScan
    const result = buildPortInventory(projects, activeRuns, listeningMap, pidNames, extraPorts)
    portScanCache = { at: Date.now(), key: cacheKey, value: result }
    return result
  }

  async function killPortProcess({ pid, port, activeRuns = [] } = {}) {
    if (platform !== 'win32') throw new Error('仅支持在 Windows 上清理端口占用进程')
    const pidNum = Number(pid)
    const portNum = Number(port)
    if (!Number.isInteger(pidNum) || pidNum <= 4) throw new Error('目标进程 PID 无效或受系统保护')
    if (pidNum === process.pid) throw new Error('禁止结束 DSH 主进程')
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) throw new Error('目标端口无效')

    for (const run of activeRuns || []) {
      if (!run?.active) continue
      if (Number(run.port) === portNum || (run.debug && Number(run.debugPort) === portNum)) {
        throw new Error(`端口 :${portNum} 由当前工作台服务「${run.name || run.directory}」托管，请直接点击停止`)
      }
    }

    const { listeningMap, pidNames } = await readListeningAndProcesses([portNum])
    const listeners = listeningMap.get(portNum) || []
    if (!listeners.some(item => item.pid === pidNum)) {
      portScanCache = { at: 0, key: '', value: null }
      return {
        killed: false,
        alreadyFree: true,
        port: portNum,
        pid: pidNum,
        message: `端口 :${portNum} 上已未检测到进程 PID ${pidNum}`,
      }
    }

    const procName = pidNames.get(pidNum) || `PID ${pidNum}`
    await execFileFn('taskkill.exe', ['/PID', String(pidNum), '/T', '/F'])
    portScanCache = { at: 0, key: '', value: null }
    return {
      killed: true,
      alreadyFree: false,
      port: portNum,
      pid: pidNum,
      processName: procName,
    }
  }

  return {
    sampleMetrics,
    scanPorts,
    killPortProcess,
  }
}
