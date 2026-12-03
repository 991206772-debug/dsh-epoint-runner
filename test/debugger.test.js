import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import {
  captureThreadDump,
  collectSourceRoots,
  createDebuggerManager,
  extractPrimaryFqcn,
  findSourceForLocation,
  listSourceFiles,
  listSourceTree,
  parseDumpOutput,
  parseHitOrStepEvent,
  parseLocalsOutput,
  parseWhereOutput,
  readSourceFile,
} from '../debugger.js'

const tick = (ms = 20) => new Promise(resolve => setTimeout(resolve, ms))

test('collectSourceRoots, listSourceFiles, readSourceFile, and findSourceForLocation span F10 includedBuilds and protect traversal', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dbg-src-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const mainDir = join(root, 'epoint-web')
  const modDir = join(root, 'epoint-core')
  await mkdir(join(mainDir, 'src', 'main', 'java', 'com', 'demo', 'web'), { recursive: true })
  await mkdir(join(modDir, 'src', 'main', 'java', 'com', 'demo', 'core'), { recursive: true })

  await writeFile(join(mainDir, 'src', 'main', 'java', 'com', 'demo', 'web', 'UserAction.java'), [
    'package com.demo.web;',
    'public class UserAction {',
    '  public String hello(String name) {',
    '    return "hi " + name;',
    '  }',
    '}',
  ].join('\n'))
  await writeFile(join(modDir, 'src', 'main', 'java', 'com', 'demo', 'core', 'UserService.java'), [
    'package com.demo.core;',
    'public class UserService {}',
  ].join('\n'))

  const project = {
    framework: 'f10',
    directory: mainDir,
    name: 'epoint-web',
    hotload: {
      includedBuilds: [{ name: 'epoint-core', directory: modDir }],
    },
  }

  const roots = await collectSourceRoots(project)
  assert.equal(roots.length, 2)
  assert.deepEqual(roots.map(r => r.moduleName), ['epoint-web', 'epoint-core'])

  const listed = await listSourceFiles(project)
  assert.equal(listed.files.length, 2)
  assert.equal(listed.truncated, false)

  const filtered = await listSourceFiles(project, 'userservice')
  assert.equal(filtered.files.length, 1)
  assert.equal(filtered.files[0].fqcn, 'com.demo.core.UserService')

  const src = await readSourceFile(project, 'epoint-web', 'com/demo/web/UserAction.java')
  assert.equal(src.fqcn, 'com.demo.web.UserAction')
  assert.equal(src.className, 'UserAction')
  assert.equal(src.lines.length, 6)

  const loc = await findSourceForLocation(project, 'com.demo.web.UserAction$Inner', 'UserAction.java')
  assert.equal(loc.fqcn, 'com.demo.web.UserAction')
  assert.equal(loc.moduleName, 'epoint-web')

  await assert.rejects(() => readSourceFile(project, 'epoint-web', '../../secret.txt'), /仅支持读取|路径不合法/)
  await assert.rejects(() => readSourceFile(project, 'epoint-web', '../Main.java'), /源码路径不合法/)

  const fqcnMeta = extractPrimaryFqcn('package a.b;\nclass Helper{}\npublic interface Api {}', 'a/b/Api.java')
  assert.equal(fqcnMeta.fqcn, 'a.b.Api')
})

test('jdb parsers parse hit/step events, where stack frames, locals, and missing -g warnings', () => {
  const hit = parseHitOrStepEvent('Breakpoint hit: "thread=http-nio-8380-exec-1", com.demo.UserAction.hello(), line=42 bci=0')
  assert.deepEqual(hit, {
    kind: 'breakpoint',
    thread: 'http-nio-8380-exec-1',
    className: 'com.demo.UserAction',
    method: 'hello',
    line: 42,
  })

  const stepEv = parseHitOrStepEvent('Step completed: "thread=main", com.demo.Main.run(), line=18 bci=5')
  assert.deepEqual(stepEv, {
    kind: 'step',
    thread: 'main',
    className: 'com.demo.Main',
    method: 'run',
    line: 18,
  })

  const frames = parseWhereOutput([
    '  [1] com.demo.UserAction.hello (UserAction.java:42)',
    '  [2] sun.reflect.NativeMethodAccessorImpl.invoke0 (Native Method)',
  ].join('\n'))
  assert.equal(frames.length, 2)
  assert.equal(frames[0].className, 'com.demo.UserAction')
  assert.equal(frames[0].line, 42)
  assert.equal(frames[1].file, 'Native Method')
  assert.equal(frames[1].line, null)

  const parsedLocals = parseLocalsOutput([
    'Method arguments:',
    'name = "alice"',
    'Local variables:',
    'count = 3',
  ].join('\n'))
  assert.equal(parsedLocals.warning, '')
  assert.deepEqual(parsedLocals.locals, [
    { group: 'arg', name: 'name', value: '"alice"' },
    { group: 'local', name: 'count', value: '3' },
  ])

  const missingDebugInfo = parseLocalsOutput('Local variable information not available. Compile with -g to generate variable information')
  assert.match(missingDebugInfo.warning, /-g/)
  assert.equal(missingDebugInfo.locals.length, 0)
})

test('captureThreadDump uses Windows port information and accepts large asynchronous jstack output', async t => {
  const jdkDir = await mkdtemp(join(tmpdir(), 'dsh-jdk-'))
  t.after(() => rm(jdkDir, { recursive: true, force: true }))
  await mkdir(join(jdkDir, 'bin'), { recursive: true })
  await writeFile(join(jdkDir, 'bin', 'jstack.exe'), '')

  const project = {
    framework: 'f9',
    directory: jdkDir,
    maven: { toolchain: { javaHome: jdkDir } },
  }

  const calls = []
  const dump = await captureThreadDump(project, {
    port: 8080,
    async runCommand(cmd, args, options) {
      await new Promise(resolve => setImmediate(resolve))
      calls.push({ cmd, args })
      if (cmd === 'netstat.exe') {
        return {
          status: 0,
          stdout: [
            'TCP    127.0.0.1:8080     127.0.0.1:50123    ESTABLISHED     1234',
            'TCP    127.0.0.1:9090      0.0.0.0:0        LISTENING       9876',
            'TCP    [::1]:8080         [::]:0            LISTENING       24680',
          ].join('\r\n'),
          stderr: '',
        }
      }
      if (cmd.endsWith('jstack.exe')) {
        const result = await promisify(execFile)(process.execPath, ['-e',
          'console.log("http-nio-8080-exec-1"); process.stdout.write(("x".repeat(1023) + "\\n").repeat(1300))',
        ], { maxBuffer: options.maxBuffer, windowsHide: true })
        return { status: 0, ...result }
      }
      assert.fail('Unexpected command ' + cmd)
    },
  })

  assert.equal(dump.pid, 24680)
  assert.match(dump.output, /http-nio-8080-exec-1/)
  assert.equal(dump.output.split('\n').length, 1200)
  assert.deepEqual(calls[0], { cmd: 'netstat.exe', args: ['-ano'] })
  assert.deepEqual(calls[1].args, ['-l', '24680'])

  const listening = { status: 0, stdout: 'TCP  127.0.0.1:8080  0.0.0.0:0  LISTENING  24680' }
  const overflow = Object.assign(new Error('stdout maxBuffer length exceeded'), {
    code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', killed: true,
  })
  await assert.rejects(captureThreadDump(project, {
    port: 8080,
    runCommand: async command => command === 'netstat.exe' ? listening : { error: overflow },
  }), /jstack\.exe.*输出超过缓冲区上限/)
})

test('debugger manager handles preset breakpoints, attach, hit pause, where/locals, eval, step, and safe detach', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dbg-mgr-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const jdkDir = join(root, 'jdk')
  const projDir = join(root, 'app')
  await mkdir(join(jdkDir, 'bin'), { recursive: true })
  await mkdir(join(projDir, 'src', 'main', 'java', 'com', 'demo'), { recursive: true })
  await writeFile(join(jdkDir, 'bin', 'jdb.exe'), '')
  await writeFile(join(projDir, 'src', 'main', 'java', 'com', 'demo', 'OrderAction.java'), [
    'package com.demo;',
    'public class OrderAction {',
    '  public void save(int id) {',
    '    System.out.println(id);',
    '  }',
    '}',
  ].join('\n'))

  const project = {
    framework: 'f9',
    directory: projDir,
    name: 'order-app',
    maven: { toolchain: { javaHome: jdkDir } },
  }

  const sentCommands = []
  const spawned = []
  const mgr = createDebuggerManager({
    spawnProcess(exe, args) {
      const proc = new EventEmitter()
      proc.stdin = new PassThrough()
      proc.stdout = new PassThrough()
      proc.stderr = new PassThrough()
      proc.kill = () => { proc.emit('exit', 0) }
      spawned.push({ exe, args, proc })

      let inBuf = ''
      proc.stdin.on('data', chunk => {
        inBuf += chunk.toString('utf8')
        const lines = inBuf.split(/\r?\n/)
        inBuf = lines.pop()
        for (const cmd of lines) {
          if (!cmd.trim()) continue
          sentCommands.push(cmd.trim())
          if (cmd.startsWith('stop at ')) {
            const target = cmd.slice('stop at '.length)
            proc.stdout.write(`Set breakpoint ${target}\n> `)
          } else if (cmd === 'where') {
            proc.stdout.write('  [1] com.demo.OrderAction.save (OrderAction.java:4)\nhttp-exec-1[1] ')
          } else if (cmd === 'locals') {
            proc.stdout.write('Method arguments:\nid = 99\nLocal variables:\nhttp-exec-1[1] ')
          } else if (cmd.startsWith('print ')) {
            const expr = cmd.slice('print '.length)
            proc.stdout.write(` ${expr} = 99\nhttp-exec-1[1] `)
          } else if (cmd === 'next') {
            proc.stdout.write('http-exec-1[1] \nStep completed: ')
            proc.stdout.write('"thread=http-exec-1", com.demo.OrderAction.save(), line=5 bci=4\nhttp-exec-1[1] ')
          } else if (cmd === 'cont') {
            proc.stdout.write('> ')
          } else if (cmd === 'exit') {
            proc.emit('exit', 0)
          }
        }
      })

      setImmediate(() => {
        proc.stderr.write('Picked up JAVA_TOOL_OPTIONS: -Duser.language=en\n')
        proc.stdout.write('Initializing jdb ...\n> ')
      })
      return proc
    },
  })

  // 1. 连接前预设断点
  const st1 = await mgr.setBreakpoint(project, {
    className: 'com.demo.OrderAction',
    line: 4,
    moduleName: 'order-app',
    relativePath: 'com/demo/OrderAction.java',
  })
  assert.equal(st1.breakpoints.length, 1)
  assert.equal(st1.breakpoints[0].verified, false)

  // 2. 挂载调试器并自动下发预设断点
  const st2 = await mgr.attach(project, { debugPort: 5005 })
  assert.equal(st2.connected, true)
  assert.equal(st2.debugPort, 5005)
  assert.ok(sentCommands.includes('stop at com.demo.OrderAction:4'))
  assert.equal(st2.breakpoints[0].verified, true)

  // 3. 模拟命中断点，验证自动拉取 where & locals + 源码定位
  spawned[0].proc.stdout.write('\r\nBreakpoint hit: ')
  spawned[0].proc.stdout.write('"thread=http-exec-1", com.demo.OrderAction.save(), line=4 bci=0\r\n')
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!sentCommands.includes('where'), 'wait for the breakpoint prompt before requesting the stack')
  spawned[0].proc.stdout.write('http-exec-1[1] ')
  await tick(60)
  const st3 = mgr.state(projDir)
  assert.equal(st3.paused, true)
  assert.equal(st3.thread, 'http-exec-1')
  assert.equal(st3.location.line, 4)
  assert.equal(st3.location.sourceFile.relativePath, 'com/demo/OrderAction.java')
  assert.equal(st3.frames[0].method, 'save')
  assert.deepEqual(st3.locals, [{ group: 'arg', name: 'id', value: '99' }])

  // 4. 表达式求值
  const evalRes = await mgr.evalExpr(projDir, 'id')
  assert.match(evalRes.result, /99/)

  // 5. 单步跳过 (next) 后位置刷新为 line 5
  const st4 = await mgr.step(projDir, 'next')
  assert.equal(st4.paused, true)
  assert.equal(st4.location.line, 5)

  // 6. 暂停中安全断开：应先发 cont 再 exit，且保留已设断点
  const st5 = await mgr.detach(projDir)
  assert.equal(st5.connected, false)
  assert.equal(st5.paused, false)
  assert.equal(st5.breakpoints.length, 1)
  assert.equal(st5.breakpoints[0].verified, false)
  const contIdx = sentCommands.lastIndexOf('cont')
  const exitIdx = sentCommands.lastIndexOf('exit')
  assert.ok(contIdx >= 0 && exitIdx > contIdx)

  await mgr.dispose()
})

test('debugger binds a source line to its anonymous class and clears that same JVM breakpoint', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh nested breakpoint '))
  t.after(() => rm(root, { recursive: true, force: true }))
  const jdkDir = join(root, 'jdk')
  const app = join(root, 'web')
  const action = join(root, 'action')
  const javaDir = join(action, 'src', 'main', 'java', 'com', 'demo')
  const classes = join(action, 'target', 'classes', 'com', 'demo')
  await mkdir(app)
  await mkdir(join(jdkDir, 'bin'), { recursive: true })
  await mkdir(javaDir, { recursive: true })
  await mkdir(classes, { recursive: true })
  await writeFile(join(jdkDir, 'bin', 'jdb.exe'), '')
  await writeFile(join(jdkDir, 'bin', 'javap.exe'), '')
  await writeFile(join(javaDir, 'OrderAction.java'), [
    'package com.demo;',
    'public class OrderAction {',
    '  void save() {',
    '    Runnable first = new Runnable() {',
    '      public void run() {',
    '        System.out.println(1);',
    '      }',
    '    };',
    '    Runnable second = new Runnable() {',
    '      public void run() {',
    '        System.out.println(2);',
    '      }',
    '    };',
    '    first.run();',
    '    second.run();',
    '  }',
    '}',
  ].join('\n'))
  const lineTables = {
    'OrderAction.class': [4, 9, 14, 15, 16],
    'OrderAction$1.class': [4, 6, 7],
    'OrderAction$2.class': [9, 11, 12],
  }
  await Promise.all(Object.keys(lineTables).map(name => writeFile(join(classes, name), '')))
  const project = {
    framework: 'f9',
    directory: app,
    name: 'web',
    maven: { toolchain: { javaHome: jdkDir }, relatedModules: [{ name: 'action', directory: action }] },
  }
  const commands = []
  const jdb = new EventEmitter()
  jdb.stdin = new PassThrough()
  jdb.stdout = new PassThrough()
  jdb.stderr = new PassThrough()
  jdb.kill = () => jdb.emit('exit', 0)
  let loaded = false
  jdb.stdin.on('data', data => {
    const command = data.toString().trim()
    commands.push(command)
    if (command === 'stop at com.demo.OrderAction:11') {
      jdb.stdout.write('Unable to set breakpoint com.demo.OrderAction:11 : No code at line 11 in com.demo.OrderAction\n> ')
    } else if (command === 'stop at com.demo.OrderAction$2:11' && !loaded) {
      jdb.stdout.write('Deferring breakpoint com.demo.OrderAction$2:11.\nIt will be set after the class is loaded.\n> ')
    } else if (command.startsWith('stop at ')) {
      jdb.stdout.write(`Set breakpoint ${command.slice(8)}\n> `)
    } else if (command.startsWith('clear ')) {
      jdb.stdout.write(`Removed: breakpoint ${command.slice(6)}\n> `)
    }
  })
  const mgr = createDebuggerManager({
    spawnProcess() {
      setImmediate(() => jdb.stdout.write('Initializing jdb ...\n> '))
      return jdb
    },
    async execFileFn(exe, args) {
      assert.equal(exe, join(jdkDir, 'bin', 'javap.exe'))
      const outputs = args.filter(arg => arg.endsWith('.class')).map(file => [
        `Classfile ${file}`,
        '  Compiled from "OrderAction.java"',
        '    LineNumberTable:',
        ...lineTables[basename(file)].map(line => `      line ${line}: 0`),
      ].join('\n'))
      return { stdout: outputs.join('\r\n') }
    },
  })
  t.after(() => mgr.dispose())

  const src = await readSourceFile(project, 'action', 'com/demo/OrderAction.java')
  const breakpoint = { className: src.fqcn, relativePath: src.relativePath, moduleName: src.moduleName, line: 11 }
  await mgr.setBreakpoint(project, breakpoint)
  const attached = await mgr.attach(project)
  assert.equal(attached.connected, true)
  assert.equal(attached.breakpoints[0].deferred, true, JSON.stringify(attached.breakpoints[0]))
  assert.equal(attached.breakpoints[0].id, 'com.demo.OrderAction:11')
  assert.ok(commands.includes('stop at com.demo.OrderAction$2:11'))

  loaded = true
  jdb.stdout.write('Set deferred breakpoint com.demo.Order')
  jdb.stdout.write('Action$2:11\r\n')
  assert.equal(mgr.state(app).breakpoints[0].verified, true)
  await mgr.removeBreakpoint(project, { id: attached.breakpoints[0].id })
  assert.equal(commands.at(-1), 'clear com.demo.OrderAction$2:11')

  const inner = await mgr.setBreakpoint(project, breakpoint)
  assert.equal(inner.breakpoints[0].verified, true)
  await mgr.setBreakpoint(project, { ...breakpoint, line: 9 })
  assert.equal(commands.at(-1), 'stop at com.demo.OrderAction:9')
  await mgr.clearBreakpoints(project)
  assert.deepEqual(commands.slice(-2), ['clear com.demo.OrderAction$2:11', 'clear com.demo.OrderAction:9'])
})

test('listSourceTree skips empty modules for initialModule and groups packages lazily by module', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dbg-tree-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const emptyWeb = join(root, 'empty-web')
  const actionMod = join(root, 'biz-action')
  await mkdir(join(emptyWeb, 'src', 'main', 'java'), { recursive: true })
  await mkdir(join(actionMod, 'src', 'main', 'java', 'com', 'epoint', 'biz', 'action'), { recursive: true })
  await mkdir(join(actionMod, 'src', 'main', 'java', 'com', 'epoint', 'biz', 'model'), { recursive: true })

  await writeFile(join(actionMod, 'src', 'main', 'java', 'com', 'epoint', 'biz', 'action', 'DemoAction.java'),
    'package com.epoint.biz.action;\npublic class DemoAction {}\n')
  await writeFile(join(actionMod, 'src', 'main', 'java', 'com', 'epoint', 'biz', 'model', 'DemoModel.java'),
    'package com.epoint.biz.model;\npublic class DemoModel {}\n')

  const project = {
    framework: 'f9',
    directory: emptyWeb,
    name: 'empty-web',
    maven: {
      relatedModules: [{ name: 'biz-action', directory: actionMod }],
    },
  }

  const rootTree = await listSourceTree(project)
  assert.equal(rootTree.rootCount, 2)
  assert.deepEqual(rootTree.modules, [
    { moduleName: 'empty-web', hasFiles: false },
    { moduleName: 'biz-action', hasFiles: true },
  ])
  assert.equal(rootTree.initialModule.moduleName, 'biz-action')
  assert.equal(rootTree.initialModule.fileCount, 2)
  assert.deepEqual(rootTree.initialModule.packages.map(p => p.packageName), [
    'com.epoint.biz.action',
    'com.epoint.biz.model',
  ])

  const modTree = await listSourceTree(project, 'biz-action')
  assert.equal(modTree.packages[0].files[0].className, 'DemoAction')
  const emptyTree = await listSourceTree(project, 'empty-web')
  assert.equal(emptyTree.fileCount, 0)
  assert.deepEqual(emptyTree.packages, [])
})

test('parseDumpOutput parses object fields, truncation, scalar values, and errors', () => {
  const objOut = parseDumpOutput([
    'pd = {',
    '    rowCount: 15',
    '    list: instance of java.util.ArrayList(id=214)',
    '}',
  ].join('\n'), 'pd')
  assert.equal(objOut.error, '')
  assert.equal(objOut.summary, '对象 · 2 个字段')
  assert.deepEqual(objOut.fields, [
    { name: 'rowCount', value: '15' },
    { name: 'list', value: 'instance of java.util.ArrayList(id=214)' },
  ])

  const manyLines = ['big = {', ...Array.from({ length: 65 }, (_, i) => `    f${i}: ${i}`), '}'].join('\n')
  const truncOut = parseDumpOutput(manyLines, 'big')
  assert.equal(truncOut.fields.length, 60)
  assert.equal(truncOut.truncated, true)
  assert.equal(truncOut.summary, '对象 · 60+ 个字段')

  const scalarOut = parseDumpOutput('count = 42', 'count')
  assert.equal(scalarOut.value, '42')
  assert.deepEqual(scalarOut.fields, [])

  const errOut = parseDumpOutput('Name unknown: foo', 'foo')
  assert.match(errOut.error, /Name unknown/)
})

test('debugger manager supports inspectExpr (dump with print fallback) and selectFrame (up/down + locals)', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-dbg-inspect-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const jdkDir = join(root, 'jdk')
  const projDir = join(root, 'app')
  await mkdir(join(jdkDir, 'bin'), { recursive: true })
  await mkdir(join(projDir, 'src', 'main', 'java', 'com', 'demo'), { recursive: true })
  await writeFile(join(jdkDir, 'bin', 'jdb.exe'), '')
  await writeFile(join(projDir, 'src', 'main', 'java', 'com', 'demo', 'OrderAction.java'),
    'package com.demo;\npublic class OrderAction {\n  void run() {}\n}\n')

  const project = {
    framework: 'f9',
    directory: projDir,
    name: 'order-app',
    maven: { toolchain: { javaHome: jdkDir } },
  }

  const commands = []
  let frameIdx = 0
  let jdbProc = null
  const mgr = createDebuggerManager({
    spawnProcess() {
      const proc = new EventEmitter()
      jdbProc = proc
      proc.stdin = new PassThrough()
      proc.stdout = new PassThrough()
      proc.stderr = new PassThrough()
      proc.kill = () => proc.emit('exit', 0)

      let buf = ''
      proc.stdin.on('data', chunk => {
        buf += chunk.toString('utf8')
        const lines = buf.split(/\r?\n/)
        buf = lines.pop()
        for (const raw of lines) {
          const cmd = raw.trim()
          if (!cmd) continue
          commands.push(cmd)
          if (cmd === 'where') {
            proc.stdout.write([
              '  [1] com.demo.OrderAction.run (OrderAction.java:3)',
              '  [2] com.demo.OrderService.save (OrderService.java:18)',
            ].join('\n') + '\nhttp-exec-1[1] ')
          } else if (cmd === 'locals') {
            proc.stdout.write(
              frameIdx === 0
                ? 'Method arguments:\nLocal variables:\npd = instance of com.demo.PageData(id=10)\nhttp-exec-1[1] '
                : 'Method arguments:\norderId = 888\nLocal variables:\nhttp-exec-1[1] ',
            )
          } else if (cmd === 'dump pd') {
            proc.stdout.write('pd = {\n    rowCount: 15\n    list: instance of java.util.ArrayList(id=21)\n}\nhttp-exec-1[1] ')
          } else if (cmd === 'dump pd.size()') {
            proc.stdout.write('Cannot dump primitive or method result\nhttp-exec-1[1] ')
          } else if (cmd === 'print pd.size()') {
            proc.stdout.write(' pd.size() = 5\nhttp-exec-1[1] ')
          } else if (cmd.startsWith('up ')) {
            frameIdx += Number(cmd.slice(3))
            proc.stdout.write('http-exec-1[1] ')
          } else if (cmd.startsWith('down ')) {
            frameIdx -= Number(cmd.slice(5))
            proc.stdout.write('http-exec-1[1] ')
          } else if (cmd === 'cont') {
            proc.stdout.write('> ')
          } else if (cmd === 'exit') {
            proc.emit('exit', 0)
          }
        }
      })

      setImmediate(() => proc.stdout.write('Initializing jdb ...\n> '))
      return proc
    },
  })
  t.after(() => mgr.dispose())

  const attached = await mgr.attach(project, { debugPort: 5005 })
  assert.equal(attached.connected, true)

  jdbProc.stdout.write('\r\nBreakpoint hit: "thread=http-exec-1", com.demo.OrderAction.run(), line=3 bci=0\r\nhttp-exec-1[1] ')
  await tick(60)
  const paused = mgr.state(projDir)
  assert.equal(paused.paused, true)
  assert.equal(paused.activeFrameIndex, 0)

  const dumpRes = await mgr.inspectExpr(projDir, 'pd')
  assert.equal(dumpRes.summary, '对象 · 2 个字段')
  assert.equal(dumpRes.fields[0].name, 'rowCount')

  const fallbackRes = await mgr.inspectExpr(projDir, 'pd.size()')
  assert.equal(fallbackRes.value, '5')
  assert.ok(commands.includes('print pd.size()'))

  const frame1 = await mgr.selectFrame(projDir, 1)
  assert.equal(frame1.activeFrameIndex, 1)
  assert.deepEqual(frame1.locals, [{ group: 'arg', name: 'orderId', value: '888' }])
  assert.ok(commands.includes('up 1'))

  const frame0 = await mgr.selectFrame(projDir, 0)
  assert.equal(frame0.activeFrameIndex, 0)
  assert.equal(frame0.locals[0].name, 'pd')
  assert.ok(commands.includes('down 1'))
})
