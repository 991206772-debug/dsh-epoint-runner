import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildPortInventory,
  createSystemMonitor,
  parseNetstatListening,
  parseTasklistCsv,
} from '../monitor.js'

test('parseNetstatListening and parseTasklistCsv parse Windows TCP listeners and process CSV rows', () => {
  const netstatOut = [
    '  Proto  Local Address          Foreign Address        State           PID',
    '  TCP    0.0.0.0:8080           0.0.0.0:0              LISTENING       1234',
    '  TCP    127.0.0.1:5005         0.0.0.0:0              LISTENING       1234',
    '  TCP    [::]:8380              [::]:0                 LISTENING       5678',
    '  TCP    127.0.0.1:8080         127.0.0.1:51234        ESTABLISHED     1234',
    '  TCP    0.0.0.0:9999           0.0.0.0:0              LISTENING       0',
  ].join('\r\n')

  const listeners = parseNetstatListening(netstatOut)
  assert.equal(listeners.get(8080)?.[0]?.pid, 1234)
  assert.equal(listeners.get(5005)?.[0]?.pid, 1234)
  assert.equal(listeners.get(8380)?.[0]?.pid, 5678)
  assert.equal(listeners.get(8080)?.length, 1)
  assert.equal(listeners.has(9999), false)

  const tasklistOut = [
    '"java.exe","1234","Console","1","240,120 K"',
    '"node, test.exe","5678","Console","1","80,000 K"',
  ].join('\r\n')
  const pidMap = parseTasklistCsv(tasklistOut)
  assert.equal(pidMap.get(1234), 'java.exe')
  assert.equal(pidMap.get(5678), 'node, test.exe')
})

test('buildPortInventory separates managed, managed_debug, conflict, and idle ports with deduplication', () => {
  const projects = [
    { directory: 'D:\\ws\\a', name: 'app-a', framework: 'f9', port: 8080 },
    { directory: 'D:\\ws\\b', name: 'app-b', framework: 'f10', port: 8380, frontend: { port: 5173, name: 'vue-web' } },
    { directory: 'D:\\ws\\c', name: 'app-c', framework: 'f10', port: 8380 },
    { directory: 'D:\\ws\\d', name: 'app-d', framework: 'f10', port: 8090 },
  ]
  const activeRuns = [
    {
      directory: 'D:\\ws\\a',
      name: 'app-a',
      framework: 'f9',
      target: 'backend',
      active: true,
      status: 'running',
      port: 8080,
      debug: true,
      debugPort: 5005,
    },
  ]
  const listeningMap = new Map([
    [8080, [{ port: 8080, pid: 111 }]],
    [5005, [{ port: 5005, pid: 111 }]],
    [8380, [{ port: 8380, pid: 222 }]],
  ])
  const pidNames = new Map([
    [111, 'java.exe'],
    [222, 'java.exe'],
  ])

  const inv = buildPortInventory(projects, activeRuns, listeningMap, pidNames)
  assert.equal(inv.summary.managedCount, 2)
  assert.equal(inv.summary.conflictCount, 1)
  assert.equal(inv.summary.idleCount, 2)

  const p8080 = inv.ports.find(p => p.port === 8080)
  const p5005 = inv.ports.find(p => p.port === 5005)
  const p8380 = inv.ports.find(p => p.port === 8380)
  const p8090 = inv.ports.find(p => p.port === 8090)

  assert.equal(p8080.state, 'managed')
  assert.equal(p5005.state, 'managed_debug')
  assert.equal(p8380.state, 'conflict')
  assert.equal(p8380.conflictPid, 222)
  assert.equal(p8380.conflictProcess, 'java.exe')
  assert.equal(p8380.sharedCount, 2)
  assert.equal(p8090.state, 'idle')
})

test('createSystemMonitor samples CPU/memory metrics and safely verifies external process kill', async () => {
  let step = 0
  const fakeOs = {
    cpus() {
      if (step === 0) return [{ times: { user: 100, nice: 0, sys: 0, irq: 0, idle: 900 } }]
      return [{ times: { user: 300, nice: 0, sys: 100, irq: 0, idle: 1000 } }]
    },
    totalmem: () => 16 * 1024 * 1024 * 1024,
    freemem: () => 8 * 1024 * 1024 * 1024,
  }

  let portOccupied = true
  const execCalls = []
  const monitor = createSystemMonitor({
    platform: 'win32',
    osModule: fakeOs,
    metricsWindowMs: 0,
    async execFileFn(cmd, args) {
      execCalls.push([cmd, ...args])
      if (cmd === 'netstat.exe') {
        return {
          stdout: portOccupied ? '  TCP    0.0.0.0:8380    0.0.0.0:0    LISTENING    24680\r\n' : '',
        }
      }
      if (cmd === 'tasklist.exe') {
        return { stdout: '"java.exe","24680","Console","1","120,000 K"\r\n' }
      }
      if (cmd === 'taskkill.exe') {
        portOccupied = false
        return { stdout: 'SUCCESS\r\n' }
      }
      throw new Error('unexpected command ' + cmd)
    },
  })

  step = 1
  const m = monitor.sampleMetrics({ force: true })
  // delta active = 300, delta idle = 100, total = 400 -> 75%
  assert.equal(m.cpuPercent, 75)
  assert.equal(m.memPercent, 50)
  assert.equal(m.cpuCores, 1)

  const activeRuns = [{ directory: 'D:\\ws\\a', name: 'a', active: true, port: 8080, debug: false }]

  await assert.rejects(() => monitor.killPortProcess({ pid: 4, port: 8380, activeRuns }), /系统保护/)
  await assert.rejects(() => monitor.killPortProcess({ pid: process.pid, port: 8380, activeRuns }), /DSH 主进程/)
  await assert.rejects(() => monitor.killPortProcess({ pid: 24680, port: 8080, activeRuns }), /托管/)

  const killed = await monitor.killPortProcess({ pid: 24680, port: 8380, activeRuns })
  assert.equal(killed.killed, true)
  assert.equal(killed.processName, 'java.exe')
  assert.ok(execCalls.some(c => c[0] === 'taskkill.exe' && c.includes('24680')))

  const alreadyFree = await monitor.killPortProcess({ pid: 24680, port: 8380, activeRuns })
  assert.equal(alreadyFree.killed, false)
  assert.equal(alreadyFree.alreadyFree, true)
})
