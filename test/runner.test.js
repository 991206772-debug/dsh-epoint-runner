import assert from 'node:assert/strict'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { buildFrontendArguments, buildMavenEnv, createRunner, createTimingsStore, resolveJrebelJvmOption } from '../runner.js'
import { watchJavaChanges } from '../jrebel.js'

const f9Toolchain = {
  javaHome: 'D:\\jdk8',
  mavenBin: 'D:\\maven\\bin\\mvn.bat',
  mavenSettings: 'D:\\maven\\conf\\settings.xml',
}

const f9Project = {
  framework: 'f9',
  directory: 'D:\\ws\\epoint-web-v9',
  name: 'epoint-web',
  displayName: 'ws / epoint-web-v9',
  port: 8080,
  url: 'http://localhost:8080/epoint-web/',
  mainClass: 'com.epoint.FrameWebApplication',
  profileMainClasses: {
    normal: 'com.epoint.FrameWebApplication',
    micro: 'com.epoint.FrameWebServiceApplication',
  },
  defaultProfile: 'normal',
  profiles: ['micro', 'normal'],
  maven: {
    hasSpringBoot: true,
    parentAggregator: null,
    relatedModules: [],
    toolchain: f9Toolchain,
  },
}

const project = {
  directory: 'D:\\workspace\\epoint-web',
  port: 8380,
  url: 'http://localhost:8380/epoint-web/',
  mainClass: 'com.epoint.FrameEsfApplication',
  defaultProfile: 'local-dev',
  profiles: ['local-dev', 'online'],
}
const tick = () => new Promise(resolve => setImmediate(resolve))

function fixture(options = {}) {
  const processes = []
  const commands = []
  const runner = createRunner({
    checkLauncher: async () => {},
    portBusy: async () => false,
    listening: async () => true,
    stopGraceMs: 10,
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(exitCode) { output.end(); exit({ exitCode }) },
        async signalForeground(signal) {
          assert.equal(signal, 'SIGINT')
          child.signals++
          if (!options.ignoreInterrupt) child.exit(130)
        },
        async terminate() { child.forced++; child.exit(1) },
      }
      commands.push(spec)
      processes.push(child)
      return child
    },
    ...options,
  })
  return { runner, commands, processes }
}

test('runs Gradle in the F10 directory and waits for the Spring Boot startup log', async () => {
  const { runner, commands, processes } = fixture()
  assert.equal((await runner.start(project)).status, 'starting')
  assert.equal(commands[0].cwd, project.directory)
  const [command, disableAutoRun, disableExpansion, execute, codePage, utf8, redirect, then, ...gradle] = commands[0].argv
  assert.match(command, /\\System32\\cmd\.exe$/i)
  assert.deepEqual([disableAutoRun, disableExpansion, execute], ['/d', '/v:off', '/c'])
  assert.match(codePage, /\\System32\\chcp\.com$/i)
  assert.deepEqual([utf8, redirect, then], ['65001', '>nul', '&&'])
  assert.deepEqual(gradle, ['gradle.bat', '--console=plain', '--no-daemon', 'bootRun'])
  const javaOptions = commands[0].env?.JAVA_TOOL_OPTIONS || ''
  for (const property of ['file.encoding', 'stdout.encoding', 'stderr.encoding']) {
    assert.ok(javaOptions.split(/\s+/).includes('-D' + property + '=UTF-8'), property)
  }
  processes[0].output.write('\x1b[32mStarted FrameEsf')
  processes[0].output.write('Application in 2.4 seconds\x1b[0m\r\n')
  await tick()
  assert.equal(runner.status(project.directory).status, 'running')
  assert.deepEqual(runner.status(project.directory, true).logs.slice(-1), ['Started FrameEsfApplication in 2.4 seconds'])
  assert.equal((await runner.stop(project.directory)).status, 'stopped')
  assert.equal(processes[0].signals, 1)
  assert.equal(processes[0].forced, 0)
})

test('后台无面板轮询时重试就绪探测，停止后不再探测', async t => {
  let probes = 0
  const { runner, processes } = fixture({
    readyRetryMs: 15, listening: async () => ++probes === 2,
  })
  t.after(() => runner.dispose())
  await runner.start(project)
  processes[0].output.write('Started FrameEsfApplication in 1 second\n')
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(runner.list()[0].status, 'running')
  assert.equal(probes, 2)
  await runner.restart(project)
  processes[1].output.write('Started FrameEsfApplication in 1 second\n')
  await tick()
  await runner.stop(project.directory)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.equal(probes, 3)
})

test('explicit Maven environment overrides inherited JVM settings without mutating either', () => {
  const inherited = process.env.MAVEN_OPTS
  const baseEnv = Object.freeze({ MAVEN_OPTS: '-Dcustom=1 -Xmx960m', JAVA_TOOL_OPTIONS: '-javaagent:jrebel.jar -Dtest=2' })
  const env = buildMavenEnv({ baseEnv })
  assert.match(env.MAVEN_OPTS, /-Dcustom=1 -Xmx960m/)
  assert.equal(env.JAVA_TOOL_OPTIONS, '-Dtest=2')
  assert.equal(process.env.MAVEN_OPTS, inherited)
})

test('concurrent readiness checks retry a closed port and record each startup once', async t => {
  const store = createTimingsStore()
  const probes = []
  const { runner, processes } = fixture({
    timingsStore: store,
    listening: () => new Promise(resolve => probes.push(resolve)),
  })
  t.after(() => runner.dispose())
  await runner.start(project)
  processes[0].output.write('Started FrameEsfApplication in 1 second\n')
  for (let i = 0; i < 4; i++) runner.status(project.directory)
  assert.equal(probes.length, 1)
  probes[0](false)
  await tick()
  assert.equal(runner.status(project.directory).status, 'starting')
  runner.status(project.directory)
  assert.equal(probes.length, 2)
  probes[1](true)
  await tick()
  assert.equal(runner.status(project.directory).status, 'running')
  assert.equal(store.get(project.directory).runCount, 1)
})

test('log cursors resume across buffer rollover, clear, restart and separate frontend output', async t => {
  const app = { ...project, frontend: { directory: join(project.directory, 'ui'), name: 'ui', port: 5173 } }
  const { runner, processes } = fixture({ checkFrontendLauncher: async () => {} })
  t.after(() => runner.dispose())
  await runner.start(app)
  await runner.startFrontend(app)
  const read = cursor => runner.status(app.directory, true, cursor)
  const source = processes[0].output
  source.write(Array.from({ length: 2000 }, (_, i) => 'old-' + i + '\n').join(''))
  const full = read('')
  assert.equal(full.logs.length, 2000)
  assert.equal(full.logKeep, 0)
  assert.deepEqual(read(full.logCursor).logs, [])
  source.write('new line\n')
  const next = read(full.logCursor)
  assert.equal(next.logKeep, 1999)
  assert.deepEqual(next.logs, ['new line'])
  const frontend = runner.statusFrontend(app.directory, true, next.logCursor)
  assert.equal(frontend.logKeep, 0)
  assert.ok(frontend.logs.length)
  assert.deepEqual(runner.statusFrontend(app.directory, true, frontend.logCursor).logs, [])
  runner.clearLogs(app.directory)
  assert.equal(read(next.logCursor).logKeep, 0)
  source.write('after clear\n')
  assert.deepEqual(read(next.logCursor).logs, ['after clear'])
  source.write(Array.from({ length: 2000 }, (_, i) => 'later-' + i + '\n').join(''))
  const expired = read(next.logCursor)
  assert.equal(expired.logKeep, 0)
  assert.deepEqual(expired.logs, read().logs)
  await runner.restart(app)
  const restarted = read(expired.logCursor)
  assert.equal(restarted.logKeep, 0)
  assert.deepEqual(restarted.logs, read().logs)
  assert.notEqual(restarted.logCursor, expired.logCursor)
})

test('launches debug on the app JVM, and restart preserves the selected dependency profile', async () => {
  const { runner, commands, processes } = fixture()
  await runner.start(project, { profile: 'online', debug: true })
  assert.deepEqual(commands[0].argv.slice(-2), ['-PpackageProfile=online', '--debug-jvm'])
  processes[0].output.write('Listening for transport dt_socket at address: 5005\n')
  assert.equal(runner.status(project.directory).status, 'waiting-debugger')
  assert.equal(runner.status(project.directory).debugAddress, '127.0.0.1:5005')
  await runner.restart(project)
  assert.deepEqual(commands[1].argv, commands[0].argv)
  assert.equal(processes[0].signals, 1)
  await runner.dispose()
  assert.equal(processes[1].signals, 1)
})

test('F9 cancels a planned start before registration and a restart before stop or relaunch', async t => {
  const relaunch = new AbortController()
  const { runner, processes } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    portBusy: async () => {
      if (processes.length) relaunch.abort()
      return false
    },
  })
  t.after(() => runner.dispose())
  const pending = new AbortController()
  const starting = runner.start(f9Project, { signal: pending.signal })
  pending.abort()
  await assert.rejects(starting, { name: 'AbortError' })
  assert.equal(processes.length, 0)
  await runner.start(f9Project)
  await assert.rejects(runner.restart(f9Project, {
    signal: pending.signal,
    beforeStop: () => assert.fail('已取消的重启不能断开调试器'),
  }), { name: 'AbortError' })
  const detach = new AbortController()
  await assert.rejects(runner.restart(f9Project, {
    signal: detach.signal,
    beforeStop: () => detach.abort(),
  }), { name: 'AbortError' })
  assert.equal(processes[0].signals, 0)
  await assert.rejects(runner.restart(f9Project, { signal: relaunch.signal }), { name: 'AbortError' })
  assert.equal(processes[0].signals, 1)
  assert.equal(processes.length, 1)
})

test('restart waits for the managed port to clear before reporting release and launching again', async t => {
  let releaseAt
  const { runner, processes } = fixture({
    portBusy: async port => {
      if (!processes.length) return false
      assert.equal(port, project.port)
      releaseAt ??= Date.now() + 300
      if (Date.now() >= releaseAt) return false
      assert.equal(processes.length, 1)
      assert.ok(!runner.status(project.directory).recentEvents.some(event => event.text.includes('已释放')))
      return true
    },
  })
  t.after(() => runner.dispose())
  await runner.start(project)
  const result = await runner.restart(project)
  assert.equal(result.status, 'starting')
  assert.equal(processes.length, 2)
  assert.ok(result.recentEvents.some(event => event.text === `已停止（端口 :${project.port} 已释放）`))
})

test('restart times out on a busy managed port without spawning or killing another process', async t => {
  const { runner, processes } = fixture({ portBusy: async () => processes.length > 0 })
  t.after(() => runner.dispose())
  await runner.start(project)
  await assert.rejects(runner.restart(project), /端口.*8380.*释放超时/)
  assert.equal(processes.length, 1)
  assert.equal(processes[0].signals, 1)
  assert.equal(processes[0].forced, 0)
  const status = runner.status(project.directory)
  assert.equal(status.active, false)
  assert.ok(!status.recentEvents.some(event => event.text.includes('已释放')))
})

test('port conflicts never start or stop a process and profile names are allowlisted', async () => {
  const { runner, processes } = fixture({ portBusy: async port => port === 5005 })
  await assert.rejects(runner.start(project, { profile: 'online & other' }), /没有这个依赖配置/)
  const result = await runner.start(project, { debug: true })
  assert.equal(result.status, 'failed')
  assert.match(result.error, /5005 已被占用/)
  await runner.stop(project.directory)
  assert.equal(processes.length, 0)
})

test('reserves ports on concurrent start and escalates only for its owned terminal', async () => {
  const { runner, processes } = fixture({ ignoreInterrupt: true })
  const start = runner.start(project)
  await assert.rejects(runner.start(project), /已.*启动任务/)
  await assert.rejects(runner.start({ ...project, directory: project.directory + '-other' }), /正在使用所需端口/)
  await start
  assert.equal((await runner.stop(project.directory)).status, 'stopped')
  assert.equal(processes[0].signals, 1)
  assert.equal(processes[0].forced, 1)
})

test('a failed startup retains the error and permits a new start', async () => {
  const { runner, processes } = fixture()
  await runner.start(project)
  processes[0].output.write('BUILD FAILED\nfailure detail')
  processes[0].exit(1)
  await tick()
  const result = runner.status(project.directory, true)
  assert.equal(result.status, 'failed')
  assert.equal(result.exitCode, 1)
  assert.ok(result.logs.includes('failure detail'))
  await runner.start(project)
  await runner.dispose()
})

test('stopping during preflight cancels startup before any process is created', async () => {
  let continuePreflight
  const { runner, processes } = fixture({
    portBusy: () => new Promise(resolve => { continuePreflight = resolve }),
  })
  const started = runner.start(project)
  await tick()
  const stopped = runner.stop(project.directory)
  continuePreflight(false)
  await started
  assert.equal((await stopped).status, 'stopped')
  assert.equal(processes.length, 0)
})

test('supports custom debugPort via init-script and detects debugger attachment', async () => {
  const { runner, commands, processes } = fixture()
  await runner.start(project, { debug: true, debugPort: 5006 })
  assert.ok(commands[0].argv.includes('--init-script'))
  assert.equal(commands[0].argv.includes('--debug-jvm'), false)
  processes[0].output.write('Listening for transport dt_socket at address: 127.0.0.1:5006\n')
  assert.equal(runner.status(project.directory).status, 'waiting-debugger')
  assert.equal(runner.status(project.directory).debugAddress, '127.0.0.1:5006')
  assert.equal(runner.list().length, 1)
  await runner.dispose()
})

test('manages sibling vue-web frontend lifecycle, port conflicts and log clearing', async () => {
  const fullProject = {
    ...project,
    displayName: '953 / epoint-web',
    frontend: {
      directory: 'D:\\workspace\\vue-web',
      name: 'vue-web',
      port: 5173,
      basePath: '/epoint-web/home/',
      url: 'http://localhost:5173/epoint-web/home/',
    },
  }
  const { runner, commands, processes } = fixture({ checkFrontendLauncher: async () => {} })
  await runner.start(fullProject)
  await runner.startFrontend(fullProject)
  assert.equal(commands[1].cwd, fullProject.frontend.directory)
  assert.deepEqual(commands[1].argv.slice(-4), ['dev', '--port', '5173', '--strictPort'])

  processes[1].output.write('  ➜  Local:   http://localhost:5173/epoint-web/home/\n')
  await tick()
  const feStatus = runner.statusFrontend(fullProject.directory, true)
  assert.equal(feStatus.status, 'running')
  assert.equal(feStatus.url, 'http://localhost:5173/epoint-web/home/')
  assert.ok(feStatus.logs.length >= 2)

  runner.clearLogs(fullProject.directory, 'frontend')
  assert.deepEqual(runner.statusFrontend(fullProject.directory, true).logs, [])

  const activeTargets = runner.list().filter(item => item.active).map(item => item.target).sort()
  assert.deepEqual(activeTargets, ['backend', 'frontend'])

  await assert.rejects(runner.start({
    ...fullProject,
    directory: 'D:\\workspace\\other\\epoint-web',
    port: 5173,
    url: 'http://localhost:5173/',
  }), /正在使用所需端口/)

  await runner.dispose()
  assert.equal(runner.statusFrontend(fullProject.directory).status, 'stopped')
})

test('bootRun injects hotload classpath and EnableDynamicAgentLoading init-script when enabled', async () => {
  const hotProject = {
    ...project,
    hotload: {
      classfileEnabled: true,
      classDirs: ['D:\\workspace\\epoint-web\\build\\classes\\java\\main', 'D:\\workspace\\lib-a\\build\\classes\\java\\main'],
      includedBuilds: [{ name: 'lib-a', directory: 'D:\\workspace\\lib-a', classDirs: ['D:\\workspace\\lib-a\\build\\classes\\java\\main'] }],
    },
  }
  const { runner, commands, processes } = fixture()
  await runner.start(hotProject)
  const idx = commands[0].argv.indexOf('--init-script')
  assert.ok(idx > 0)
  const initScript = await readFile(commands[0].argv[idx + 1], 'utf8')
  assert.match(initScript, /-XX:\+EnableDynamicAgentLoading/)
  assert.match(initScript, /epoint-web\\\\build\\\\classes\\\\java\\\\main/)
  assert.match(initScript, /lib-a\\\\build\\\\classes\\\\java\\\\main/)

  processes[0].output.write('ClassFile 监控服务已启动\n')
  processes[0].output.write('热加载类 FooService 成功\n')
  assert.equal(runner.status(hotProject.directory).hotloadReady, true)
  assert.equal(runner.status(hotProject.directory).hotloadCount, 1)
  await runner.dispose()
})

test('hotCompile builds main and includedBuilds without stopping running backend, and hot-deploys JARs', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f10-hot-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const webDir = join(root, 'epoint-web')
  const libDir = join(root, 'lib-a')
  const watchDir = join(root, 'jar-watch')
  await mkdir(join(libDir, 'build', 'libs'), { recursive: true })
  await writeFile(join(libDir, 'build', 'libs', 'lib-a-1.0.jar'), 'jar-bytes')
  await writeFile(join(libDir, 'build', 'libs', 'lib-a-1.0-sources.jar'), 'src-bytes')

  const hotProject = {
    ...project,
    directory: webDir,
    hotload: {
      classfileEnabled: true,
      jarWatchEnabled: true,
      jarWatchPath: watchDir,
      includedBuilds: [{ name: 'lib-a', directory: libDir, classDirs: [] }],
      classDirs: [],
    },
  }

  let autoExitCompile = true
  let compileExitCode = 0
  const { runner, commands, processes } = fixture({
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(code) { output.end(); exit({ exitCode: code }) },
        async signalForeground() { child.signals++; child.exit(130) },
        async terminate() { child.forced++; child.exit(1) },
      }
      commands.push(spec)
      processes.push(child)
      if (autoExitCompile && !spec.argv.includes('bootRun')) {
        setImmediate(() => child.exit(compileExitCode))
      }
      return child
    },
  })

  await runner.start(hotProject)
  processes[0].output.write('Started FrameEsfApplication in 1.2 seconds\n')
  await tick()
  assert.equal(runner.status(webDir).status, 'running')

  // 成功热编译主工程 + lib-a
  const okRes = await runner.hotCompile(hotProject, { mode: 'classes' })
  assert.equal(okRes.compileState.status, 'ok')
  assert.equal(commands.length, 3)
  assert.equal(commands[1].cwd, webDir)
  assert.equal(commands[2].cwd, libDir)

  // 编译失败不中断运行中的后端
  compileExitCode = 1
  const failRes = await runner.hotCompile(hotProject, { mode: 'classes' })
  assert.equal(failRes.compileState.status, 'failed')
  assert.equal(failRes.status, 'running')
  assert.equal(failRes.active, true)

  // JAR 热部署原子复制（过滤 -sources.jar）
  compileExitCode = 0
  const jarRes = await runner.hotCompile(hotProject, { mode: 'jar' })
  assert.equal(jarRes.compileState.status, 'ok')
  assert.deepEqual(jarRes.compileState.deployed, ['lib-a-1.0.jar'])
  const copied = await readFile(join(watchDir, 'lib-a-1.0.jar'), 'utf8')
  assert.equal(copied, 'jar-bytes')

  // 防重入测试
  autoExitCompile = false
  const pendingCompile = runner.hotCompile(hotProject, { mode: 'classes' })
  await tick()
  await assert.rejects(runner.hotCompile(hotProject, { mode: 'classes' }), /正在执行热编译/)
  autoExitCompile = true
  processes.at(-1).exit(0)
  await pendingCompile

  await runner.dispose()
})

test('installFrontendDeps detects missingDeps, runs pnpm install in installDirectory and prevents reentry', async () => {
  const fullProject = {
    ...project,
    frontend: {
      directory: 'D:\\workspace\\vue-web',
      installDirectory: 'D:\\workspace',
      name: 'vue-web',
      port: 5173,
      basePath: '/epoint-web/home/',
      url: 'http://localhost:5173/epoint-web/home/',
    },
  }
  let autoExitInstall = false
  let installCode = 0
  const { runner, commands, processes } = fixture({
    checkFrontendLauncher: async () => {},
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(code) { output.end(); exit({ exitCode: code }) },
        async signalForeground() { child.signals++; child.exit(130) },
        async terminate() { child.forced++; child.exit(1) },
      }
      commands.push(spec)
      processes.push(child)
      if (autoExitInstall) setImmediate(() => child.exit(installCode))
      return child
    },
  })

  await runner.startFrontend(fullProject)
  processes[0].output.write("WARN  Local package.json exists, but node_modules missing, did you mean to install?\n")
  processes[0].exit(1)
  await tick()
  assert.equal(runner.statusFrontend(fullProject.directory).missingDeps, true)

  autoExitInstall = true
  installCode = 1
  const failRes = await runner.installFrontendDeps(fullProject)
  assert.equal(failRes.installState.status, 'failed')
  assert.equal(commands[1].cwd, 'D:\\workspace')
  assert.deepEqual(commands[1].argv.slice(-2), ['pnpm.cmd', 'install'])
  assert.equal(failRes.missingDeps, true)

  installCode = 0
  const okRes = await runner.installFrontendDeps(fullProject)
  assert.equal(okRes.installState.status, 'ok')
  assert.equal(okRes.missingDeps, false)

  autoExitInstall = false
  const pending = runner.installFrontendDeps(fullProject)
  await tick()
  await assert.rejects(runner.installFrontendDeps(fullProject), /正在安装前端依赖/)
  processes.at(-1).exit(0)
  await pending

  await runner.dispose()
})

test('runs F9 Maven tomcat7:run with aggregator prebuild (without JDWP/JRebel) and detects debug & ready', async t => {
  const { jdk64Dir, dll64 } = await jrebelFixture(t)
  const inheritedMavenOpts = process.env.MAVEN_OPTS
  process.env.MAVEN_OPTS = '-Xms512m -Xmx2048m'
  t.after(() => {
    if (inheritedMavenOpts === undefined) delete process.env.MAVEN_OPTS
    else process.env.MAVEN_OPTS = inheritedMavenOpts
  })
  const aiProject = {
    ...f9Project,
    maven: {
      ...f9Project.maven,
      toolchain: { ...f9Toolchain, javaHome: jdk64Dir, jrebelJar: dll64 },
      parentAggregator: {
        directory: 'D:\\ws\\epoint-aiproject-parent',
        name: 'epoint-aiproject-parent',
        moduleArgs: ['epoint-aiproject-common', 'epoint-aiproject-api', 'epoint-aiproject-service'],
      },
      relatedModules: [
        { artifactId: 'epoint-aiproject-parent', packaging: 'pom', directory: 'D:\\ws\\epoint-aiproject-parent' },
        { name: 'epoint-aiproject-common', artifactId: 'epoint-aiproject-common', packaging: 'jar', directory: 'D:\\ws\\epoint-aiproject-parent\\epoint-aiproject-common' },
        { name: 'epoint-aiproject-api', artifactId: 'epoint-aiproject-api', packaging: 'jar', directory: 'D:\\ws\\epoint-aiproject-parent\\epoint-aiproject-api' },
        { name: 'epoint-aiproject-service', artifactId: 'epoint-aiproject-service', packaging: 'jar', directory: 'D:\\ws\\epoint-aiproject-parent\\epoint-aiproject-service' },
      ],
    },
  }

  const { runner, commands, processes } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    httpReady: async () => true,
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(code) { output.end(); exit({ exitCode: code }) },
        async signalForeground() { child.signals++; child.exit(130) },
        async terminate() { child.forced++; child.exit(1) },
      }
      commands.push(spec)
      processes.push(child)
      if (spec.argv.includes('install') || spec.argv.includes('compile')) {
        setImmediate(() => child.exit(0))
      }
      return child
    },
  })

  const jvmMemoryOptions = '-Xms2048m -Xmx4096m -XX:MetaspaceSize=512m'
  await runner.start(aiProject, { profile: 'micro', debug: true, debugPort: 5007, jrebel: true, jvmMemoryOptions })
  assert.equal(commands.length, 3)
  const [parentInstall, modulesInstall, startup] = commands
  for (const { argv } of [parentInstall, modulesInstall, startup]) {
    assert.ok(argv.includes('-nsu'))
    assert.ok(!argv.includes('-o') && !argv.includes('-U'))
  }
  assert.ok(startup.env.MAVEN_OPTS.includes(jvmMemoryOptions))
  assert.equal(parentInstall.env.MAVEN_OPTS, modulesInstall.env.MAVEN_OPTS)
  assert.doesNotMatch(parentInstall.env.MAVEN_OPTS, /-XX:MetaspaceSize=512m/)
  assert.equal(parentInstall.cwd, 'D:\\ws\\epoint-aiproject-parent')
  assert.deepEqual(parentInstall.argv.slice(-3), ['-N', 'install', '-DskipTests'])
  assert.equal(modulesInstall.cwd, parentInstall.cwd)
  assert.ok(modulesInstall.argv.includes('-pl'))
  assert.ok(modulesInstall.argv.includes('epoint-aiproject-common,epoint-aiproject-api,epoint-aiproject-service'))
  const prebuilt = runner.status(aiProject.directory)
  const syncStage = prebuilt.stages.find(stage => stage.id === 'sync')
  assert.equal(syncStage.label, '同步 3 个源码模块')
  assert.equal(syncStage.subSteps.length, 2)
  assert.ok(prebuilt.recentEvents.some(event => event.text === '正在同步 3 个源码模块…'))
  for (const build of [parentInstall, modulesInstall]) {
    assert.doesNotMatch(build.env.MAVEN_OPTS || '', /jdwp|javaagent|agentpath/)
    assert.equal(build.env.JAVA_TOOL_OPTIONS, undefined)
  }

  assert.equal(startup.cwd, aiProject.directory)
  assert.ok(startup.argv.includes('-Pmicro'))
  assert.ok(startup.argv.includes('tomcat7:run'))
  assert.equal(startup.env.JAVA_HOME, jdk64Dir)
  assert.equal(startup.env.M2_HOME, 'D:\\maven')
  assert.match(startup.env.MAVEN_OPTS, /address=127\.0\.0\.1:5007/)
  assert.ok(startup.env.MAVEN_OPTS.includes(`-agentpath:${dll64}`))

  const { output } = processes[2]
  output.write('Listening for transport dt_socket at address: 5007\n')
  assert.equal(runner.status(aiProject.directory).status, 'waiting-debugger')
  output.write('[INFO] Scanning for projects...\n')
  assert.equal(runner.status(aiProject.directory).status, 'starting')
  output.write('JRebel: Directory \'D:\\ws\\classes\' will be monitored for changes.\n')
  output.write('Started FrameWebServiceApplication in 5.2 seconds\n')
  await tick()
  assert.equal(runner.status(aiProject.directory).status, 'running')
  assert.equal(runner.status(aiProject.directory).hotloadReady, true)

  // 开启 JRebel 时 hotCompile(classes) 仅执行 compile 而不触发 install
  const compileRes = await runner.hotCompile(aiProject, { mode: 'classes' })
  assert.equal(compileRes.compileState.status, 'ok')
  assert.equal(commands.length, 5)
  for (const compile of commands.slice(3)) {
    assert.ok(compile.argv.includes('compile'))
    assert.equal(compile.argv.includes('install'), false)
    assert.doesNotMatch(compile.env.MAVEN_OPTS, /-XX:MetaspaceSize=512m/)
  }

  await runner.hotCompile(aiProject, { mode: 'sync', updateSnapshots: true })
  assert.deepEqual(commands.slice(5, 8).map(command => command.argv.includes('-U')), [true, true, true])
  await runner.restart(aiProject, { updateSnapshots: true })
  assert.ok(commands.slice(8, 11).every(({ argv }) => !argv.includes('-nsu')))
  assert.deepEqual(commands.slice(8, 11).map(command => command.argv.includes('-U')), [true, true, true])
  assert.ok(commands[10].env.MAVEN_OPTS.includes(jvmMemoryOptions))
  await assert.rejects(runner.restart(aiProject, { jvmMemoryOptions: '-Xms4g -Xmx2g' }), /-Xms.*-Xmx/)
  await assert.rejects(runner.restart(aiProject, {
    jvmMemoryOptions: '-Xms3072m',
    beforeStop: () => assert.fail('Invalid memory options must leave the current debugger and process alone'),
  }), /启动时的堆.*3072.*堆上限.*2048/)
  assert.equal(commands.length, 11)
  assert.equal(processes[10].signals, 0)
  assert.equal(runner.status(aiProject.directory).active, true)
  await runner.restart(aiProject, { jvmMemoryOptions: '' })
  assert.deepEqual(commands.slice(11).map(command => command.argv.includes('-U')), [false, false, false])
  assert.doesNotMatch(commands.at(-1).env.MAVEN_OPTS, /-XX:MetaspaceSize=512m/)

  await runner.dispose()
})

test('F9 JRebel mounts resolved workspace JARs, reports monitored modules and removes launch files', async t => {
  const { root, jdk64Dir, dll64 } = await jrebelFixture(t)
  const web = join(root, 'Web project')
  const pom = '<project><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId>'
    + '<configuration><additionalClasspathDirs><additionalClasspathDir>existing</additionalClasspathDir>'
    + '</additionalClasspathDirs></configuration></plugin></plugins></build></project>'
  await mkdir(web)
  await writeFile(join(web, 'pom.xml'), pom)
  const modules = []
  for (const name of ['feature', 'other-version']) {
    const directory = join(root, name)
    const classesDirectory = join(directory, 'out', 'classes')
    const sourceDirectory = join(directory, 'src', 'main', 'java')
    await mkdir(classesDirectory, { recursive: true })
    await mkdir(sourceDirectory, { recursive: true })
    modules.push({
      artifactId: name, groupId: 'sample', version: '1-SNAPSHOT', packaging: 'jar',
      directory, classesDirectory, sourceDirectory,
    })
  }
  const app = {
    ...f9Project, directory: web,
    maven: {
      ...f9Project.maven, hasRebelXml: true, relatedModules: modules,
      toolchain: { ...f9Toolchain, javaHome: jdk64Dir, jrebelJar: dll64 },
    },
  }
  const commands = []
  const processes = []
  let dependencyExitCode = 0
  let dependencyReport
  const { runner } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    async spawnTerminal(spec) {
      const output = new PassThrough()
      const { promise: done, resolve } = Promise.withResolvers()
      const child = {
        output, done,
        exit(exitCode) { output.end(); resolve({ exitCode }) },
        async signalForeground() { child.exit(130) },
        async terminate() { child.exit(1) },
      }
      commands.push(spec)
      processes.push(child)
      if (spec.argv.includes('dependency:list')) {
        dependencyReport = spec.argv.find(arg => arg.startsWith('-DoutputFile=')).slice('-DoutputFile='.length)
        await writeFile(dependencyReport, 'The following files have been resolved:\n'
          + '   sample:feature:jar:1-SNAPSHOT:compile\n'
          + '   sample:other-version:jar:2:runtime\n'
          + '   sample:other-version:jar:1-SNAPSHOT:provided\n'
          + '   sample:other-version:jar:tests:1-SNAPSHOT:compile\n')
        setImmediate(() => child.exit(dependencyExitCode))
      }
      return child
    },
  })
  t.after(() => runner.dispose())

  await runner.start(app, { profile: 'micro', jrebel: true, syncModules: false })
  assert.equal(commands.length, 2)
  const [dependencyCheck, startup] = commands
  assert.ok(dependencyCheck.argv.includes('dependency:list'))
  assert.ok(dependencyCheck.argv.includes('-Pmicro'))
  assert.ok(dependencyCheck.argv.includes('-o'))
  assert.ok(!dependencyCheck.argv.includes('-U'))
  assert.doesNotMatch(dependencyCheck.env.MAVEN_OPTS, /agentpath|jdwp/)
  assert.ok(startup.argv.includes('tomcat7:run'))
  assert.ok(startup.argv.includes('-Pmicro'))
  const runtimePom = join(web, startup.argv[startup.argv.indexOf('-f') + 1])
  const launchXml = await readFile(runtimePom, 'utf8')
  assert.equal(await readFile(join(web, 'pom.xml'), 'utf8'), pom)
  assert.match(launchXml, /<additionalClasspathDir>existing<\/additionalClasspathDir>/)
  const runtimeDirectory = [...launchXml.matchAll(/<additionalClasspathDir>([^<]+)<\/additionalClasspathDir>/g)].at(-1)[1]
  const rebelXml = await readFile(join(runtimeDirectory, 'rebel.xml'), 'utf8')
  assert.ok(rebelXml.includes(modules[0].classesDirectory.replaceAll('\\', '/')))
  assert.doesNotMatch(rebelXml, /other-version/)
  assert.match(rebelXml, /include name="\*\*\/\*\.class"/)

  processes.at(-1).output.write(`JRebel: Directory '${modules[0].classesDirectory.replaceAll('\\', '/')}' will be monitored for changes.\n`)
  assert.deepEqual(runner.status(web).jrebelModules.map(module => [module.name, module.monitored]), [
    ['feature', true], ['other-version', false],
  ])

  await runner.restart(app, { jrebel: false })
  assert.equal(commands.length, 3)
  assert.equal(commands.at(-1).argv.includes('-f'), false)
  await assert.rejects(readFile(runtimePom), { code: 'ENOENT' })
  await assert.rejects(readFile(join(runtimeDirectory, 'rebel.xml')), { code: 'ENOENT' })

  const childPom = '<project><parent><groupId>sample</groupId><artifactId>web-parent</artifactId>'
    + '<version>1</version></parent><artifactId>web</artifactId><packaging>war</packaging></project>'
  await writeFile(join(web, 'pom.xml'), childPom)
  const inheritedApp = { ...app, maven: { ...app.maven, tomcat7Inherited: true } }
  await runner.restart(inheritedApp, { jrebel: true, updateSnapshots: true })
  const refreshedDependencyCheck = commands.at(-2).argv
  assert.ok(refreshedDependencyCheck.includes('dependency:list'))
  assert.ok(refreshedDependencyCheck.includes('-U'))
  assert.ok(!refreshedDependencyCheck.includes('-o'))
  const inheritedArgs = commands.at(-1).argv
  assert.ok(inheritedArgs.includes('-U'))
  assert.ok(inheritedArgs.includes('-f'))
  const inheritedLaunch = join(web, inheritedArgs[inheritedArgs.indexOf('-f') + 1])
  const inheritedXml = await readFile(inheritedLaunch, 'utf8')
  assert.match(inheritedXml, /<parent>.*<artifactId>web-parent<\/artifactId>.*<\/parent>/)
  assert.match(inheritedXml, /<groupId>org\.apache\.tomcat\.maven<\/groupId><artifactId>tomcat7-maven-plugin<\/artifactId>/)
  assert.match(inheritedXml, /<additionalClasspathDirs combine\.children="append">/)
  assert.equal(await readFile(join(web, 'pom.xml'), 'utf8'), childPom)

  dependencyExitCode = 1
  const fallback = await runner.restart(inheritedApp, { jrebel: true })
  assert.equal(fallback.status, 'starting')
  assert.equal(fallback.jrebelModules.every(module => !module.monitored), true)
  assert.match(fallback.logs.join('\n'), /自动映射失败.*退出码 1/)
  assert.equal(commands.at(-1).argv.includes('-f'), false)
  await assert.rejects(readFile(inheritedLaunch), { code: 'ENOENT' })
  await assert.rejects(readFile(dependencyReport), { code: 'ENOENT' })
})

test('F9 only caches matching runtime versions and regenerates the JRebel launch files', async t => {
  const { root, jdk64Dir, dll64 } = await jrebelFixture(t)
  const web = join(root, 'Web Project')
  const repository = join(root, 'local repo')
  const settings = join(root, 'settings.xml')
  const parent = join(root, 'pom.xml')
  const feature = {
    directory: join(root, 'feature'), groupId: 'demo', artifactId: 'feature', version: '1-SNAPSHOT',
    packaging: 'jar', sourceDirectory: join(root, 'feature/src/main/java'), classesDirectory: join(root, 'feature/target/classes'),
  }
  const installed = join(repository, 'demo/feature/1-SNAPSHOT/feature-1-SNAPSHOT')
  const launcher = join(root, 'Maven/bin/mvn.bat')
  for (const path of [web, feature.sourceDirectory, feature.classesDirectory, join(root, 'Maven/bin'),
    join(repository, 'demo/feature/1-SNAPSHOT')]) await mkdir(path, { recursive: true })
  const featurePom = '<project><groupId>demo</groupId><artifactId>feature</artifactId><version>1-SNAPSHOT</version></project>'
  const base = '<project><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version><packaging>pom</packaging></project>'
  const pom = '<project><parent><groupId>demo</groupId><artifactId>parent</artifactId><version>1</version></parent>'
    + '<artifactId>web</artifactId><dependencies><dependency><groupId>demo</groupId><artifactId>feature</artifactId>'
    + '<version>1-SNAPSHOT</version></dependency></dependencies><build><plugins><plugin><artifactId>tomcat7-maven-plugin</artifactId>'
    + '</plugin></plugins></build></project>'
  const settingsText = '<settings><localRepository>${env.MAVEN_CONFIG}</localRepository></settings>'
  const baseEnv = { MAVEN_CONFIG: repository }
  await writeFile(launcher, '')
  await writeFile(parent, base)
  await writeFile(join(web, 'pom.xml'), pom)
  await writeFile(join(feature.directory, 'pom.xml'), featurePom)
  await writeFile(installed + '.pom', featurePom)
  await writeFile(installed + '.jar', '')
  await writeFile(settings, settingsText)
  const app = { ...f9Project, directory: web, maven: {
    relatedModules: [feature],
    toolchain: { javaHome: jdk64Dir, jrebelJar: dll64, mavenBin: launcher, mavenSettings: settings },
  } }
  const reports = []
  const launches = []
  let version = '1-SNAPSHOT'
  const { runner } = fixture({
    getBaseEnv: () => baseEnv,
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
    async spawnTerminal(spec) {
      const output = new PassThrough()
      const { promise: done, resolve } = Promise.withResolvers()
      function stop() { output.end(); resolve({ exitCode: 0 }) }
      if (spec.argv.includes('tomcat7:run')) launches.push(spec)
      else {
        if (spec.argv.includes('dependency:list')) {
          reports.push(spec)
          const file = spec.argv.find(arg => arg.startsWith('-DoutputFile=')).slice('-DoutputFile='.length)
          await writeFile(file, 'demo:feature:jar:' + version + ':compile\n')
        }
        setImmediate(stop)
      }
      return { output, done, async signalForeground() { stop() }, async terminate() { stop() } }
    },
  })
  t.after(() => runner.dispose())
  const options = { jrebel: true, syncModules: false, debug: true, profile: 'micro' }
  await runner.start(app, options)
  const launchPom = () => join(web, launches.at(-1).argv[launches.at(-1).argv.indexOf('-f') + 1])
  const original = launchPom()
  const second = await runner.restart(app)
  assert.equal(reports.length, 1)
  assert.match(second.logs.join('\n'), /JRebel.*缓存/)
  assert.notEqual(original, launchPom())
  await assert.rejects(readFile(original), { code: 'ENOENT' })
  assert.match(await readFile(launchPom(), 'utf8'), /additionalClasspathDir/)
  assert.match(launches.at(-1).env.MAVEN_OPTS, /jdwp=.*-agentpath:/)
  for (const [path, text] of [[parent, base], [join(web, 'pom.xml'), pom], [settings, settingsText],
    [join(feature.directory, 'pom.xml'), featurePom], [installed + '.pom', featurePom]]) {
    const count = reports.length
    await writeFile(path, text + '\n<!-- changed -->')
    await runner.restart(app)
    assert.equal(reports.length, count + 1, path)
  }
  await runner.restart(app, { profile: 'normal' })
  assert.equal(reports.length, 7)
  await writeFile(installed + '.jar', 'same coordinate, updated JAR')
  await runner.restart(app)
  assert.equal(reports.length, 8)
  await runner.restart(app, { updateSnapshots: true })
  assert.equal(reports.length, 9)
  assert.ok(reports.at(-1).argv.includes('-U'))
  await runner.stop(web)
  await runner.hotCompile(app, { mode: 'clean', profile: 'normal' })
  version = '2'
  await runner.start(app, { ...options, profile: 'normal' })
  assert.equal(reports.length, 10)
  assert.ok(!launches.at(-1).argv.includes('-f'))
  await runner.restart(app)
  assert.equal(reports.length, 11)
})

test('F9 缓存按本次 Maven 参数和配置隔离', async t => {
  const { root } = await jrebelFixture(t)
  const { jrebelCacheKey } = await import('../f9-speed.js')
  const run = { cwd: root, project: f9Project }
  const settings = join(root, 'settings.xml')
  await writeFile(settings, '<settings/>')
  await writeFile(join(root, 'pom.xml'), '<project><artifactId>app</artifactId></project>')
  const key = env => jrebelCacheKey(run, { mavenBin: 'mvn.cmd', mavenSettings: settings }, [], [], env)
  const initial = await key({})
  assert.notEqual(await key({ MAVEN_ARGS: '-Palt' }), initial)
  assert.notEqual(await key({ MAVEN_CONFIG: root }), initial)
  assert.equal(await key({}), initial)
})

test('F9 内置 Tomcat 配置按本次环境解析仓库并传给 jar 子进程', { skip: process.platform !== 'win32' }, async t => {
  const { root, jdk64Dir } = await jrebelFixture(t)
  const settings = join(root, 'settings.xml')
  await writeFile(settings, '<settings><localRepository>${env.MAVEN_CONFIG}</localRepository></settings>')
  await writeFile(join(root, 'pom.xml'), '<project><artifactId>web</artifactId><build><plugins><plugin>'
    + '<artifactId>tomcat7-maven-plugin</artifactId><dependencies><dependency><groupId>org.apache.tomcat.embed</groupId>'
    + '<artifactId>tomcat-embed-core</artifactId><version>7.0.99</version></dependency></dependencies>'
    + '</plugin></plugins></build></project>')
  // 用当前 Node 模拟 jar.exe，检查真实子进程收到的参数和环境。
  await copyFile(process.execPath, join(jdk64Dir, 'bin', 'jar.exe'))
  const probe = join(root, 'probe.cjs')
  await writeFile(probe, [
    "const fs = require('node:fs'), path = require('node:path')",
    'const [, , jar, entry] = process.argv',
    "if (jar !== path.join(process.env.MAVEN_CONFIG, 'org/apache/tomcat/embed/tomcat-embed-core/7.0.99/tomcat-embed-core-7.0.99.jar')) process.exit(1)",
    'fs.mkdirSync(path.dirname(entry), { recursive: true })',
    "fs.writeFileSync(entry, 'probe=' + process.env.MAVEN_ARGS)",
    'process.exit(0)',
  ].join('\n'))
  const baseEnv = { SystemRoot: process.env.SystemRoot, MAVEN_CONFIG: root, MAVEN_ARGS: '-Ptest',
    NODE_OPTIONS: '--require="' + probe.replaceAll('\\', '/') + '"' }
  const { runner, commands } = fixture({
    getBaseEnv: () => baseEnv,
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())
  const toolchain = { javaHome: jdk64Dir, mavenBin: 'mvn.cmd', mavenSettings: settings }
  const result = await runner.start({ ...f9Project, directory: root, maven: { toolchain } }, { skipJars: ['test.jar'] })
  const option = commands[0].env.MAVEN_OPTS.match(/-Dcatalina.config=([^\s"]+)/)
  assert.ok(option, result.logs.join('\n'))
  assert.match(await readFile(fileURLToPath(option[1]), 'utf8'), /probe=-Ptest/)
})

test('F9 Tomcat annotation exclusions preserve local defaults and only affect the runtime process', async t => {
  const { root, jdk64Dir } = await jrebelFixture(t)
  const web = join(root, 'web space')
  const conf = join(web, 'target/tomcat/conf')
  await mkdir(conf, { recursive: true })
  const old = 'tomcat.util.scan.DefaultJarScanner.jarsToSkip=unchanged.jar\n'
    + 'org.apache.catalina.startup.ContextConfig.jarsToSkip=first.jar,\\\n  second.jar\n'
  const source = join(conf, 'catalina.properties')
  await writeFile(source, old)
  await writeFile(join(web, 'pom.xml'), '<project><artifactId>web</artifactId></project>')
  const { runner, commands } = fixture({
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())
  const app = { ...f9Project, directory: web, maven: { toolchain: { javaHome: jdk64Dir, mavenBin: 'mvn.cmd' } } }
  await runner.start(app, { skipJars: ['sample-lib-1.2.jar', 'sample-lib-1.2.jar'] })
  const option = commands[0].env.MAVEN_OPTS.match(/-Dcatalina.config=([^\s"]+)/)
  assert.ok(option)
  const path = fileURLToPath(option[1])
  const current = await readFile(path, 'utf8')
  assert.match(current, /ContextConfig.jarsToSkip=first.jar,second.jar,sample-lib-1\.2\.jar\s*$/)
  assert.equal(current.match(/DefaultJarScanner.jarsToSkip=unchanged.jar/g)?.length, 1)
  assert.equal(await readFile(source, 'utf8'), old)
  for (const invalid of [['../x.jar'], ['*.jar'], ['foo.jar,other.jar'], ['abc.jar\nsetting=x.jar'], 'x.jar']) {
    await assert.rejects(runner.restart(app, { skipJars: invalid }), /JAR/)
    assert.ok(runner.status(web).active)
  }
  await runner.restart(app, { skipJars: [] })
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  assert.doesNotMatch(commands.at(-1).env.MAVEN_OPTS, /-Dcatalina\.config/)
  await runner.stop(web)
  await assert.rejects(runner.start(app, { skipJars: ['*.jar'] }), /JAR/)
  await rm(source)
  const fallback = await runner.start(app, { skipJars: ['library.jar'] })
  assert.match(fallback.logs.join('\n'), /未应用 Tomcat 注解扫描排除项/)
  assert.doesNotMatch(commands.at(-1).env.MAVEN_OPTS, /-Dcatalina\.config/)
})

test('Java watcher verifies content before reporting saves, nameless events, reverts and deletions', async t => {
  const { root } = await jrebelFixture(t)
  const sources = join(root, 'module a', 'src', 'main', 'java')
  const relative = join('demo', 'Service.java')
  const file = join(sources, relative)
  await mkdir(join(sources, 'demo'), { recursive: true })
  await writeFile(file, 'class Service { int a; }')
  let notify
  const errors = []
  const tracker = watchJavaChanges([sources], {
    watchDirectory(dir, opts, callback) {
      notify = callback
      return { on() {}, close() {} }
    },
    onError: error => errors.push(error),
  })
  t.after(() => tracker.close())
  await tracker.ready
  const check = async (event, path, pending) => {
    notify(event, path)
    await tracker.snapshot()
    assert.equal(tracker.pending, pending, `${event} ${path}`)
  }
  await check('change', relative, false)
  await writeFile(file, 'class Service { int a; }')
  await check('rename', relative, false)
  await check('change', null, false)
  await check('rename', '../outside.java', false)
  await writeFile(file, 'class Service { int b; }')
  await check('change', undefined, true)
  await writeFile(file, 'class Service { int a; }')
  await check('change', relative, false)
  await rm(file)
  await check('rename', null, true)
  const deletion = await tracker.snapshot()
  await tracker.clearCompiled(deletion)
  assert.equal(tracker.pending, false)
  await writeFile(file, 'class Service { int a; }')
  await check('rename', relative, true)
  await rm(file)
  await check('rename', relative, false)
  assert.deepEqual(errors, [])
})

test('real Java watcher ignores timestamps and same-content replacements, detects edits and package moves', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-java-watch-'))
  const dir = join(root, 'demo')
  const file = join(dir, 'Example.java')
  const original = 'class Example { int a; }'
  await mkdir(dir)
  await writeFile(file, original)
  const errors = []
  const tracker = watchJavaChanges([root], {
    moduleNames: new Map([[root, 'web']]),
    onError: error => errors.push(error),
  })
  t.after(async () => {
    tracker.close()
    await rm(root, { recursive: true, force: true })
  })
  const expectFiles = async expected => {
    for (let i = 0; i < 100 && tracker.files.length !== expected.length; i++) {
      await new Promise(resolve => setTimeout(resolve, 30))
    }
    assert.deepEqual(tracker.files, expected)
  }
  await tracker.ready
  await utimes(file, 1, 1)
  await writeFile(file + '.tmp', original)
  await rename(file + '.tmp', file)
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.equal(tracker.pending, false)
  await writeFile(file, 'class Example { int b; }')
  await expectFiles(['web/demo/Example.java'])
  await writeFile(file, original)
  await expectFiles([])
  await rename(dir, join(root, 'moved'))
  await expectFiles(['web/demo/Example.java', 'web/moved/Example.java'])
  await rename(join(root, 'moved'), dir)
  await expectFiles([])
  assert.deepEqual(errors, [])
})

test('Java watcher advances only the compiled snapshot, including reverts during a build and same-named modules', async t => {
  const { root } = await jrebelFixture(t)
  const dirs = [join(root, 'web'), join(root, 'lib')]
  const callbacks = new Map()
  for (const dir of dirs) {
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'Same.java'), 'class Same {}')
  }
  const tracker = watchJavaChanges(dirs, {
    watchDirectory(dir, opts, cb) {
      callbacks.set(dir, cb)
      return { on() {}, close() {} }
    },
    onError: assert.fail,
  })
  t.after(() => tracker.close())
  await tracker.ready
  const save = async (dir, text) => {
    await writeFile(join(dir, 'Same.java'), text)
    callbacks.get(dir)('change', 'Same.java')
  }
  await save(dirs[0], 'class Same { int x; }')
  const batch = await tracker.snapshot()
  await save(dirs[0], 'class Same {}')
  await save(dirs[1], 'class Same { int x; }')
  await tracker.clearCompiled(batch)
  assert.equal(tracker.pending, true)
  await save(dirs[1], 'class Same {}')
  await tracker.snapshot()
  assert.equal(tracker.pending, true, 'reverting during compilation still differs from the compiled version')
  await save(dirs[0], 'class Same { int x; }')
  await tracker.snapshot()
  assert.equal(tracker.pending, false)
})

test('F9 reports Java edits, no-op builds and only matching JRebel reloads', async t => {
  const { root, jdk64Dir, dll64 } = await jrebelFixture(t)
  const directory = join(root, 'web')
  const sourceDirectory = join(directory, 'src', 'main', 'java')
  const dependencySources = join(root, 'local module', 'src', 'main', 'java')
  const service = join(dependencySources, 'demo', 'Service.java')
  await mkdir(sourceDirectory, { recursive: true })
  await mkdir(join(dependencySources, 'demo'), { recursive: true })
  await writeFile(service, 'class Service {}')
  const app = {
    ...f9Project, directory,
    maven: {
      ...f9Project.maven, sourceDirectory,
      relatedModules: [{ artifactId: 'local-module', packaging: 'jar', directory: join(root, 'local module'), sourceDirectory: dependencySources }],
      toolchain: { ...f9Toolchain, javaHome: jdk64Dir, jrebelJar: dll64 },
    },
  }
  const callbacks = new Map()
  const closed = new Set()
  let serverOutput
  let compileLog = '[INFO] Nothing to compile - all classes are up to date'
  let editDuringCompile
  let exitCode = 0
  const { runner } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    watchJavaDirectory(dir, options, notify) {
      assert.deepEqual(options, { recursive: true, persistent: false })
      callbacks.set(dir, notify)
      return { on() {}, close() { closed.add(dir) } }
    },
    async spawnTerminal(spec) {
      const output = new PassThrough()
      const { promise: done, resolve } = Promise.withResolvers()
      const child = {
        output, done,
        exit(code) { output.end(); resolve({ exitCode: code }) },
        async signalForeground() { child.exit(130) },
        async terminate() { child.exit(1) },
      }
      if (spec.argv.includes('compile')) {
        setImmediate(async () => {
          if (spec.cwd === app.maven.relatedModules[0].directory) await editDuringCompile?.()
          output.write(compileLog + '\n')
          child.exit(exitCode)
        })
      } else {
        serverOutput = output
      }
      return child
    },
  })
  t.after(() => runner.dispose())
  await runner.start(app, { jrebel: true, syncModules: false })
  serverOutput.write("JRebel: Directory 'D:/example/classes' will be monitored for changes.\n")
  serverOutput.write("JRebel: Reloading class 'demo.Service'.\n")

  const noOp = await runner.hotCompile(app)
  assert.match(noOp.compileState.message, /本次没有新编译的 Java 类/)
  assert.equal(noOp.hotloadCount, 1)
  assert.equal(noOp.compileState.reloadedClasses, undefined)
  assert.deepEqual([...callbacks.keys()].sort(), [dependencySources, sourceDirectory].sort())

  const dependencyChanged = callbacks.get(dependencySources)
  dependencyChanged('change', 'application.properties')
  assert.equal(Boolean(runner.status(directory).javaChangesPending), false)
  await writeFile(service, 'class Service { int a; }')
  dependencyChanged('rename', join('demo', 'Service.java'))
  for (let i = 0; i < 100 && !runner.status(directory).javaChangesPending; i++) {
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(runner.status(directory).javaChangesPending, true)
  assert.deepEqual(runner.status(directory).javaChangedFiles, ['local-module/demo/Service.java'])
  compileLog = '[INFO] Compiling 1 source file to D:/example/classes'
  editDuringCompile = async () => {
    await writeFile(service, 'class Service { int b; }')
    dependencyChanged('change', join('demo', 'Service.java'))
  }
  const compiled = await runner.hotCompile(app)
  assert.match(compiled.compileState.message, /访问相关功能/)
  assert.equal(compiled.javaChangesPending, true)
  serverOutput.write("JRebel: Reloading class 'demo.Other'.\n")
  assert.equal(runner.status(directory).compileState.reloadedClasses, undefined)
  serverOutput.write("JRebel: Reloading class 'demo.Service'.\n")
  assert.deepEqual(runner.status(directory).compileState.reloadedClasses, ['demo.Service'])
  assert.match(runner.status(directory).compileState.message, /已确认重载/)

  editDuringCompile = null
  exitCode = 1
  assert.equal((await runner.hotCompile(app)).compileState.status, 'failed')
  assert.equal(runner.status(directory).javaChangesPending, true)
  exitCode = 0
  editDuringCompile = () => serverOutput.write("JRebel: Reloading class 'demo.Service'.\n")
  const reloadedDuringCompile = await runner.hotCompile(app)
  assert.equal(reloadedDuringCompile.javaChangesPending, false)
  assert.equal(reloadedDuringCompile.javaChangedFiles, undefined)
  assert.deepEqual(reloadedDuringCompile.compileState.reloadedClasses, ['demo.Service'])
  await runner.stop(directory)
  assert.deepEqual([...closed].sort(), [dependencySources, sourceDirectory].sort())
})

test('F9 loose modules build sequentially in order, fail fast on prebuild error, and legacy 9.3.4 reaches running via Tomcat port listening', async t => {
  const { jdk64Dir, dll64 } = await jrebelFixture(t)
  const qhProject = {
    ...f9Project,
    directory: 'D:\\ws\\7.11\\epoint-web-qhzwdt',
    mainClass: null,
    profiles: [],
    defaultProfile: null,
    maven: {
      hasSpringBoot: false,
      parentAggregator: null,
      relatedModules: [
        { name: 'api', artifactId: 'api', packaging: 'jar', directory: 'D:\\ws\\7.11\\api' },
        { name: 'impl', artifactId: 'impl', packaging: 'jar', directory: 'D:\\ws\\7.11\\impl' },
      ],
      toolchain: { ...f9Toolchain, javaHome: jdk64Dir, jrebelJar: dll64 },
    },
  }

  let failFirst = true
  let compileFail = false
  const { runner, commands, processes } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    httpReady: async () => true,
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(code) { output.end(); exit({ exitCode: code }) },
        async signalForeground() { child.signals++; child.exit(130) },
        async terminate() { child.forced++; child.exit(1) },
      }
      commands.push(spec)
      processes.push(child)
      if (spec.argv.includes('install') || spec.argv.includes('compile')) {
        const shouldFail = spec.argv.includes('install') ? failFirst : compileFail
        setImmediate(() => child.exit(shouldFail ? 1 : 0))
      }
      return child
    },
  })

  const failedStart = await runner.start(qhProject)
  assert.equal(failedStart.status, 'failed')
  assert.match(failedStart.error, /api 构建失败/)
  assert.equal(commands.length, 1)

  failFirst = false
  commands.length = 0
  await runner.start(qhProject)
  assert.equal(commands.length, 3)
  assert.equal(commands[0].cwd, 'D:\\ws\\7.11\\api')
  assert.equal(commands[1].cwd, 'D:\\ws\\7.11\\impl')
  assert.equal(commands[2].cwd, qhProject.directory)

  processes.at(-1).output.write('[INFO] Running war on http://localhost:8070/\n')
  await tick()
  assert.equal(runner.status(qhProject.directory).status, 'running')

  // hotCompile sync mode 成功 & 失败不中断运行中的后端进程
  await runner.hotCompile(qhProject, { mode: 'sync' })
  assert.equal(runner.status(qhProject.directory).compileState.status, 'ok')
  assert.equal(runner.status(qhProject.directory).status, 'running')

  compileFail = true
  const syncFailRes = await runner.hotCompile(qhProject, { mode: 'sync' })
  assert.equal(syncFailRes.compileState.status, 'failed')
  assert.equal(syncFailRes.status, 'running')
  assert.equal(syncFailRes.active, true)

  // restart 支持覆盖新的 jrebel 开关并立即生效
  await runner.restart(qhProject, { jrebel: true })
  assert.ok(commands.at(-1).env.MAVEN_OPTS.includes(`-agentpath:${dll64}`))
  assert.equal(runner.status(qhProject.directory).jrebel, true)

  await runner.dispose()
})

test('F9 clean uses the selected topology, leaves the app stopped, and excludes concurrent builds', async t => {
  const { runner, processes, commands } = fixture({
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())
  const root = join(f9Project.directory, '..')
  const modules = [
    { directory: root, packaging: 'pom', name: 'parent' },
    { directory: join(root, 'micro shared'), packaging: 'jar', name: 'shared' },
    { directory: join(root, 'micro service'), packaging: 'jar', name: 'service' },
  ]
  const app = { ...f9Project, maven: { ...f9Project.maven, profileTopologies: {
    micro: { relatedModules: modules, parentAggregator: { directory: root, moduleArgs: ['micro shared', 'micro service'] } },
  } } }
  const building = runner.hotCompile(app, { mode: 'clean', profile: 'micro', updateSnapshots: true, moduleSyncMode: 'parallel' })
  await tick()
  assert.equal(runner.status(app.directory).compiling, true)
  await assert.rejects(runner.start(app), /正在.*构建/)
  await assert.rejects(runner.hotCompile(app, { mode: 'sync' }), /正在.*构建/)
  assert.equal(commands[0].cwd, root)
  assert.deepEqual(commands[0].argv.slice(-4), ['-U', '-N', 'install', '-DskipTests'])
  processes[0].exit(0)
  await tick()
  assert.deepEqual(commands[1].argv.slice(-8), ['-U', '-pl', 'micro shared,micro service', '-T', '2', 'clean', 'install', '-DskipTests'])
  processes[1].exit(0)
  await tick()
  assert.deepEqual(commands[2].argv.slice(-4), ['-Pmicro', '-U', 'clean', 'compile'])
  processes[2].exit(0)
  const result = await building
  assert.equal(result.compileState.status, 'ok')
  assert.equal(result.active, false)
  assert.equal(commands.length, 3)

  const single = runner.hotCompile(app, { mode: 'clean', profile: '' })
  await tick()
  assert.deepEqual(commands[3].argv.slice(-2), ['clean', 'compile'])
  assert.ok(!commands[3].argv.some(arg => arg.startsWith('-P') || arg === '-U'))
  processes[3].exit(7)
  assert.match((await single).compileState.message, /epoint-web.*退出码 7/)

  await runner.start(app, { profile: 'micro', syncModules: false })
  await assert.rejects(runner.hotCompile(app, { mode: 'clean' }), /请先停止后端服务/)
  const activeSync = runner.hotCompile(app, { mode: 'sync', profile: '' })
  await tick()
  await assert.rejects(runner.restart(app), /正在.*构建/)
  for (let i = 5; i <= 6; i++) {
    assert.ok(!commands[i].argv.includes('-Pmicro'))
    processes[i].exit(0)
    await tick()
  }
  assert.deepEqual(commands[7].argv.slice(-2), ['-Pmicro', 'compile'])
  processes[7].exit(0)
  assert.equal((await activeSync).compileState.status, 'ok')
  await runner.stop(app.directory)
})

test('F9 parallel sync installs parent POMs before one reactor and stops on cancel or failure', async t => {
  const root = 'D:\\Workspace With Spaces\\bridge'
  const app = {
    ...f9Project,
    directory: root + '\\web',
    maven: {
      ...f9Project.maven,
      syncReactor: { directory: root, moduleArgs: ['components/asset suite/api', 'components/bidcheck/api'] },
      relatedModules: [
        { artifactId: 'asset-parent', packaging: 'pom', directory: root + '\\components\\asset suite' },
        { artifactId: 'asset-api', packaging: 'jar', directory: root + '\\components\\asset suite\\api' },
        { artifactId: 'bidcheck-api', packaging: 'jar', directory: root + '\\components\\bidcheck\\api' },
      ],
    },
  }
  const { runner, commands, processes } = fixture({
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())

  const starting = runner.start(app, { moduleSyncMode: 'parallel', updateSnapshots: true })
  await tick()
  assert.equal(commands.length, 1)
  assert.equal(commands[0].cwd, app.maven.relatedModules[0].directory)
  assert.ok(commands[0].argv.includes('-N'))
  assert.ok(!commands[0].argv.includes('-T'))
  const overlap = runner.hotCompile(app, { mode: 'sync' }).then(() => '', error => error.message)
  await tick()
  assert.equal(commands.length, 1)
  assert.match(await overlap, /正在准备启动/)
  processes[0].exit(0)
  await tick()
  assert.equal(commands.length, 2)
  assert.equal(commands[1].cwd, root)
  assert.deepEqual(commands[1].argv.slice(-6), [
    '-pl', 'components/asset suite/api,components/bidcheck/api', '-T', '2', 'install', '-DskipTests',
  ])
  assert.ok(commands[1].argv.includes('-U'))
  const syncing = runner.status(app.directory).stages.find(stage => stage.id === 'sync')
  assert.deepEqual(syncing.subSteps.map(step => step.status), ['ok', 'running'])
  assert.match(syncing.subSteps[1].label, /并行/)
  await runner.stop(app.directory)
  assert.equal((await starting).status, 'stopped')
  assert.equal(processes[1].signals, 1)
  assert.equal(commands.length, 2)

  const retry = runner.start(app, { moduleSyncMode: 'parallel' })
  await tick()
  processes[2].exit(0)
  await tick()
  processes[3].exit(1)
  assert.equal((await retry).status, 'failed')
  assert.equal(commands.length, 4)

  const serial = runner.start(app, { moduleSyncMode: 'legacy' })
  for (const [offset, module] of app.maven.relatedModules.entries()) {
    await tick()
    const index = 4 + offset
    assert.equal(commands[index]?.cwd, module.directory)
    assert.ok(!commands[index].argv.includes('-T'))
    processes[index].exit(0)
  }
  await serial
  assert.ok(commands.at(-1).argv.includes('tomcat7:run'))
  assert.ok(!commands.at(-1).argv.includes('-T'))

  const syncingManually = runner.hotCompile(app, { mode: 'sync', moduleSyncMode: 'reactor' })
  await tick()
  processes[8].exit(0)
  await tick()
  assert.equal(commands[9].cwd, root)
  assert.deepEqual(commands[9].argv.slice(-4), [
    '-pl', 'components/asset suite/api,components/bidcheck/api', 'install', '-DskipTests',
  ])
  assert.ok(!commands[9].argv.includes('-T'))
  processes[9].exit(0)
  await tick()
  assert.ok(commands[10].argv.includes('compile'))
  assert.ok(!commands[10].argv.includes('-T'))
  processes[10].exit(0)
  assert.equal((await syncingManually).compileState.status, 'ok')
})

test('manages first-class frontend projects with npm/vue-cli args, direct start/stop/restart, and recentEvents', async () => {
  assert.deepEqual(buildFrontendArguments(5175, 'npm.cmd', { script: 'dev', bundler: 'vite' }).slice(-6), [
    'npm.cmd', 'run', 'dev', '--', '--port', '5175', '--strictPort',
  ].slice(-6))
  assert.deepEqual(buildFrontendArguments(8080, 'npm.cmd', { script: 'serve', bundler: 'vue-cli' }).slice(-6), [
    'npm.cmd', 'run', 'serve', '--', '--port', '8080',
  ])

  const feProject = {
    framework: 'frontend',
    directory: 'D:\\ws\\demo-suite\\h5-vue',
    name: 'h5-vue',
    port: 5175,
    basePath: '/',
    url: 'http://localhost:5175/',
    web: {
      packageManager: 'npm',
      launcher: 'npm.cmd',
      devScript: 'dev',
      bundler: 'vite',
      installDirectory: 'D:\\ws\\demo-suite\\h5-vue',
      depsInstalled: true,
    },
  }

  const launchersChecked = []
  const { runner, commands, processes } = fixture({
    checkFrontendLauncher: async launcher => { launchersChecked.push(launcher) },
  })

  await runner.start(feProject)
  assert.deepEqual(launchersChecked, ['npm.cmd'])
  assert.equal(commands[0].cwd, feProject.directory)
  assert.ok(commands[0].argv.includes('npm.cmd'))
  assert.ok(commands[0].argv.includes('--'))

  processes[0].output.write('  ➜  Local:   http://localhost:5175/\n')
  await tick()
  const st = runner.status(feProject.directory, true)
  assert.equal(st.status, 'running')
  assert.equal(st.framework, 'frontend')
  assert.ok(st.recentEvents.some(ev => ev.level === 'ok'))

  await runner.restart(feProject)
  assert.equal(processes[0].signals, 1)
  assert.equal(commands.length, 2)

  await runner.stop(feProject.directory)
  assert.equal(runner.status(feProject.directory).status, 'stopped')
  await runner.dispose()
})

test('supports non-blocking debug (debugSuspend: false) for F10 and F9 and toggling debug on restart', async () => {
  const { runner, commands, processes } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    httpReady: async () => true,
  })

  // F10 开启非阻塞调试（suspend=n）：即便是 5005 默认端口也通过 init-script 注入 suspend=n
  await runner.start(project, { debug: true, debugPort: 5005, debugSuspend: false })
  assert.ok(!commands[0].argv.includes('--debug-jvm'))
  const initIdx = commands[0].argv.indexOf('--init-script')
  assert.ok(initIdx > 0)
  const initScript = await readFile(commands[0].argv[initIdx + 1], 'utf8')
  assert.match(initScript, /suspend=n,address=127\.0\.0\.1:5005/)

  processes[0].output.write('Listening for transport dt_socket at address: 5005\n')
  await tick()
  assert.equal(runner.status(project.directory).status, 'starting')
  processes[0].output.write('Started FrameEsfApplication in 1.2 seconds\n')
  await tick()
  const f10Status = runner.status(project.directory)
  assert.equal(f10Status.status, 'running')
  assert.equal(f10Status.debug, true)
  assert.equal(f10Status.debugSuspend, false)
  assert.equal(f10Status.debugAddress, '127.0.0.1:5005')

  await runner.stop(project.directory)

  // F9 普通启动后可通过 restart({ debug: true, debugSuspend: false }) 一键切入调试模式
  await runner.start(f9Project, { debug: false })
  assert.ok(!commands[1].env.MAVEN_OPTS.includes('jdwp'))
  processes[1].output.write('Started FrameWebApplication in 2.0 seconds\n')
  await tick()

  await runner.restart(f9Project, { debug: true, debugSuspend: false, debugPort: 5009 })
  assert.match(commands[2].env.MAVEN_OPTS, /transport=dt_socket,server=y,suspend=n,address=127\.0\.0\.1:5009/)
  assert.equal(runner.status(f9Project.directory).debug, true)
  assert.equal(runner.status(f9Project.directory).debugSuspend, false)
  assert.equal(runner.status(f9Project.directory).debugPort, 5009)

  await runner.dispose()
})

test('F10 uses configured gradleLauncher without injecting JAVA_HOME and guides when missing', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f10-env-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const customLauncher = join(root, 'my-gradle21.cmd')
  await writeFile(customLauncher, '@echo off\r\n')

  const { runner, commands } = fixture({
    getEnvironment: async () => ({
      effective: {
        f10: { gradleLauncher: customLauncher, javaHome: '' },
        f9: {},
        frontend: {},
        defaults: { debugPort: 5005 },
      },
    }),
  })
  // 去掉 fixture 默认写死的空 checkLauncher，验证真实文件检查 + 自定义启动器
  const customRunner = createRunner({
    portBusy: async () => false,
    listening: async () => true,
    stopGraceMs: 10,
    getEnvironment: async () => ({
      effective: {
        f10: { gradleLauncher: customLauncher, javaHome: '' },
        f9: {},
        frontend: { npmBin: 'D:\\custom-node\\npm.cmd' },
        defaults: { debugPort: 5005 },
      },
    }),
    checkFrontendLauncher: async () => {},
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(exitCode) { output.end(); exit({ exitCode }) },
        async signalForeground() { child.exit(130) },
        async terminate() { child.exit(1) },
      }
      commands.push(spec)
      return child
    },
  })

  await customRunner.start(project)
  assert.ok(commands[0].argv.includes(customLauncher))
  assert.equal(commands[0].env?.JAVA_HOME, undefined)
  await customRunner.startFrontend({
    ...project,
    frontend: {
      directory: 'D:\\ws\\vue-web',
      name: 'vue-web',
      port: 5173,
      packageManager: 'npm',
      launcher: 'npm.cmd',
      devScript: 'dev',
      bundler: 'vite',
    },
  })
  assert.ok(commands[1].argv.includes('D:\\custom-node\\npm.cmd'))
  assert.ok(commands[1].argv.includes('--'))
  await customRunner.dispose()

  // 未探测到且未配置时应报错引导去「环境配置」
  const missingRunner = createRunner({
    portBusy: async () => false,
    listening: async () => true,
    stopGraceMs: 10,
    getEnvironment: async () => ({
      effective: { f10: { gradleLauncher: '', javaHome: '' }, f9: {}, frontend: {}, defaults: { debugPort: 5005 } },
    }),
    async spawnTerminal() { assert.fail('must not spawn when launcher missing') },
  })
  const failed = await missingRunner.start(project)
  assert.equal(failed.status, 'failed')
  assert.match(failed.error, /环境配置/)
  await runner.dispose()
})

function windowsBinary(machine) {
  const header = Buffer.alloc(70)
  header.write('MZ')
  header.writeUInt32LE(64, 0x3c)
  header.write('PE\0\0', 64)
  header.writeUInt16LE(machine, 68)
  return header
}

async function jrebelFixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-f10-jrebel-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const jrebelDir = join(root, 'Eclipse (x86)', 'jrebel')
  const libDir = join(jrebelDir, 'lib')
  const jdk64Dir = join(root, 'jdk64')
  const jdk32Dir = join(root, 'jdk32')
  await mkdir(libDir, { recursive: true })
  await mkdir(join(jdk64Dir, 'bin'), { recursive: true })
  await mkdir(join(jdk32Dir, 'bin'), { recursive: true })
  const jarPath = join(jrebelDir, 'jrebel.jar')
  const dll64 = join(libDir, 'jrebel64.dll')
  const dll32 = join(jrebelDir, 'jrebel32.dll')
  await writeFile(jarPath, '')
  await writeFile(dll64, windowsBinary(0x8664))
  await writeFile(dll32, windowsBinary(0x014c))
  await writeFile(join(jdk64Dir, 'bin', 'java.exe'), windowsBinary(0x8664))
  await writeFile(join(jdk32Dir, 'bin', 'java.exe'), windowsBinary(0x014c))
  await writeFile(join(jdk64Dir, 'release'), 'OS_ARCH="amd64"\n')
  await writeFile(join(jdk32Dir, 'release'), 'OS_ARCH="x86"\n')
  return { root, jrebelDir, jdk64Dir, jdk32Dir, jarPath, dll64, dll32 }
}

test('F9 resolves a matching JRebel DLL across candidate directories and rejects incompatible files', async t => {
  const { jdk64Dir, jdk32Dir, jarPath, dll64, dll32 } = await jrebelFixture(t)
  assert.equal(resolveJrebelJvmOption(jarPath, jdk64Dir), `"-agentpath:${dll64}"`)
  assert.equal(resolveJrebelJvmOption(jarPath, jdk32Dir), `"-agentpath:${dll32}"`)
  assert.equal(resolveJrebelJvmOption(dll64, jdk64Dir), `"-agentpath:${dll64}"`)
  assert.throws(() => resolveJrebelJvmOption(dll64, jdk32Dir), /JRebel.*(?:位数|架构)/)
  await rm(dll32)
  assert.throws(() => resolveJrebelJvmOption(jarPath, jdk32Dir), /jrebel32\.dll/)
  await rm(dll64)
  assert.throws(() => resolveJrebelJvmOption(jarPath, jdk64Dir), /jrebel64\.dll/)

  const legacy = join(jdk64Dir, 'legacy', 'jrebel.jar')
  await mkdir(join(jdk64Dir, 'legacy'))
  await writeFile(legacy, '')
  assert.ok(resolveJrebelJvmOption(legacy, jdk64Dir).includes('-javaagent:'))
})

test('F9 strips inherited JRebel and JDWP from Maven builds and starts with only the selected agents', async t => {
  const { jdk64Dir, jdk32Dir, jrebelDir } = await jrebelFixture(t)
  const customAgent = join(jrebelDir, 'custom agent.dll')
  await writeFile(customAgent, windowsBinary(0x8664))
  const inherited = {
    MAVEN_OPTS: '-Xmx768m -Dmaven.repo.local="E:\\Shared Cache\\maven" -javaagent:"E:\\Old Eclipse\\jrebel.jar" -javaagent:E:\\other-agent.jar',
    JAVA_TOOL_OPTIONS: `"-agentpath:E:\\Other Tools\\jrebel64.dll" '-agentpath:${customAgent}' -Dapp.name='local test' -XX:MetaspaceSize=64m`,
    _JAVA_OPTIONS: '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=6000 "-XX:MaxHeapSize=1g" -Xms128m',
  }
  for (const [key, value] of Object.entries(inherited)) {
    const previous = process.env[key]
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
    process.env[key] = value
  }

  const prebuild = buildMavenEnv({ javaHome: jdk32Dir, jrebelJar: customAgent, jrebel: false })
  assert.doesNotMatch(prebuild.MAVEN_OPTS, /jrebel|jdwp/i)
  assert.match(prebuild.MAVEN_OPTS, /-Xmx768m -Dmaven.repo.local="E:\\Shared Cache\\maven" -javaagent:E:\\other-agent\.jar/)
  assert.equal(prebuild.JAVA_TOOL_OPTIONS, "-Dapp.name='local test' -XX:MetaspaceSize=64m")
  assert.equal(prebuild._JAVA_OPTIONS, '"-XX:MaxHeapSize=1g" -Xms128m')

  const startup = buildMavenEnv({
    javaHome: jdk64Dir, jrebelJar: customAgent, debug: true, debugPort: 5010,
    jvmMemoryOptions: '-Xms2g -Xmx4g -XX:MetaspaceSize=512m',
  })
  assert.ok(startup.MAVEN_OPTS.includes(`"-agentpath:${customAgent}"`))
  assert.equal((startup.MAVEN_OPTS.match(/-agentpath:/gi) || []).length, 1)
  assert.equal(startup.JAVA_TOOL_OPTIONS, "-Dapp.name='local test'")
  assert.match(startup.MAVEN_OPTS, /address=127\.0\.0\.1:5010/)
  assert.match(startup.MAVEN_OPTS, /-Xms2g -Xmx4g -XX:MetaspaceSize=512m/)
  assert.doesNotMatch(startup.MAVEN_OPTS, /-Xmx768m/)
  assert.match(startup.MAVEN_OPTS, /-Dmaven.repo.local="E:\\Shared Cache\\maven"/)
  assert.throws(() => buildMavenEnv({ jvmMemoryOptions: '-Xmx2g -Xmx4g' }), /重复/)
  assert.throws(() => buildMavenEnv({ jvmMemoryOptions: '-Xmx0m' }), /JVM 内存参数/)
  assert.throws(() => buildMavenEnv({ jvmMemoryOptions: '-Dexample=value' }), /JVM 内存参数/)
  assert.throws(() => buildMavenEnv({
    javaHome: jdk64Dir, jvmMemoryOptions: '-Xms1536m',
  }), /启动时的堆.*1536.*堆上限.*1024/)
  assert.throws(() => buildMavenEnv({
    javaHome: jdk32Dir, jvmMemoryOptions: '-Xms512m -Xmx4g',
  }), /32 位 JDK/)
  assert.equal(startup._JAVA_OPTIONS, '')
  assert.equal(process.env.MAVEN_OPTS, inherited.MAVEN_OPTS)
})

test('F9 recommends memory only from the running JVM evidence', async t => {
  const { jdk64Dir } = await jrebelFixture(t)
  const inherited = ['MAVEN_OPTS', 'JAVA_TOOL_OPTIONS', '_JAVA_OPTIONS'].map(key => [key, process.env[key]])
  for (const [key] of inherited) delete process.env[key]
  t.after(() => {
    for (const [key, value] of inherited) {
      if (value !== undefined) process.env[key] = value
      else delete process.env[key]
    }
  })
  const app = { ...f9Project, maven: { ...f9Project.maven, toolchain: { ...f9Toolchain, javaHome: jdk64Dir } } }
  const { runner, commands, processes } = fixture({
    httpReady: async () => true,
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())

  process.env.MAVEN_OPTS = '-XX:+PrintGCDateStamps'
  await runner.start(app, { jvmMemoryOptions: '-Xms512m -Xmx2048m -XX:MetaspaceSize=64m' })
  assert.match(commands[0].env.MAVEN_OPTS, /-verbose:gc/)
  assert.match(commands[0].env.MAVEN_OPTS, /-XX:\+PrintGCDateStamps/)
  const gc = (cause, seconds) => '[Full GC (' + cause + ') 10000K->8000K(524288K), ' + seconds + ' secs]\n'
  const { output } = processes[0]
  output.write(gc('System.gc()', 4).repeat(4))
  output.write(gc('Allocation Failure', 0.06).repeat(13))
  output.write(gc('Metadata GC Threshold', 2).repeat(3))
  assert.equal(runner.status(app.directory).jvmMemoryAdvice, undefined)
  output.write('Server startup in 12000 ms\n')
  await tick()
  const metadata = runner.status(app.directory).jvmMemoryAdvice
  assert.equal(metadata?.reason, 'metaspace-gc')
  assert.equal(metadata.fullGcCount, 3)
  assert.equal(metadata.pauseMs, 6000)
  assert.deepEqual(metadata.options, { metaspaceMb: 512 })

  output.write('java.lang.OutOfMemoryError: Java heap space\n')
  const heap = runner.status(app.directory).jvmMemoryAdvice
  assert.equal(heap?.reason, 'heap-oom')
  assert.deepEqual(heap.options, { maxMb: 4096 })

  await runner.restart(app)
  const restarted = processes[1].output
  restarted.write(gc('Ergonomics', 0.05).repeat(13))
  restarted.write(gc('System.gc()', 4).repeat(3))
  restarted.write('Server startup in 9000 ms\n')
  await tick()
  assert.equal(runner.status(app.directory).jvmMemoryAdvice, undefined)
  restarted.write(gc('Allocation Failure', 2).repeat(5))
  assert.equal(runner.status(app.directory).jvmMemoryAdvice, undefined)

  process.env.MAVEN_OPTS = '-XX:+PrintGCDetails'
  await runner.restart(app)
  assert.doesNotMatch(commands[2].env.MAVEN_OPTS, /-verbose:gc/)
  assert.match(commands[2].env.MAVEN_OPTS, /-XX:\+PrintGCDetails/)
  processes[2].output.write(
    '0.290: [Full GC (Ergonomics) [PSYoungGen: 10K->0K(64K)] [ParOldGen: 100K->80K(100K)] 110K->80K(164K), [Metaspace: 4K->4K(8K)], 2.0000000 secs] [Times: user=2.00 sys=0.00, real=2.00 secs]\n'.repeat(3)
      + 'Server startup in 8000 ms\n',
  )
  await tick()
  const startupHeap = runner.status(app.directory).jvmMemoryAdvice
  assert.equal(startupHeap?.reason, 'heap-gc')
  assert.deepEqual(startupHeap.options, { maxMb: 4096, initialMb: 2048 })
})

test('F9 rechecks the auto-detected agent when the project uses a different JDK', async t => {
  const { jrebelDir, jdk32Dir, jdk64Dir, dll64, dll32 } = await jrebelFixture(t)
  const oldRebelHome = process.env.JREBEL_HOME
  const oldAgentPath = process.env.JREBEL_JAR
  process.env.JREBEL_HOME = jrebelDir
  delete process.env.JREBEL_JAR
  t.after(() => {
    if (oldRebelHome === undefined) delete process.env.JREBEL_HOME
    else process.env.JREBEL_HOME = oldRebelHome
    if (oldAgentPath !== undefined) process.env.JREBEL_JAR = oldAgentPath
  })

  const app = {
    ...f9Project,
    maven: { ...f9Project.maven, toolchain: { ...f9Toolchain, javaHome: jdk64Dir, jrebelJar: dll64 } },
  }
  const { runner, commands } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())
  const runtime = await runner.start(app, { jrebel: true, javaHome: jdk32Dir })
  assert.equal(runtime.status, 'starting')
  assert.equal(commands.length, 1)
  assert.ok(commands[0].env.MAVEN_OPTS.includes(`-agentpath:${dll32}`))
  assert.match(commands[0].env.MAVEN_OPTS, /-Xmx1024m/)
})

test('autoDebugPort allocates distinct free debug ports for concurrent projects and skips busy host ports', async t => {
  const { runner, commands } = fixture({
    portBusy: async port => port === 5006,
    checkLauncher: async () => {},
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())

  const appA = {
    ...project,
    directory: 'D:\\workspace\\953\\epoint-web',
    displayName: '953 / epoint-web',
    port: 8380,
    url: 'http://localhost:8380/epoint-web/',
  }
  const appB = {
    ...f9Project,
    directory: 'D:\\workspace\\aiproject\\epoint-web',
    displayName: 'aiproject / epoint-web',
    port: 8080,
    url: 'http://localhost:8080/epoint-web/',
    maven: { ...f9Project.maven, relatedModules: [] },
  }

  const [rtA, rtB] = await Promise.all([
    runner.start(appA, { debug: true, debugPort: 5005, autoDebugPort: true }),
    runner.start(appB, { debug: true, debugPort: 5005, autoDebugPort: true }),
  ])
  assert.equal(rtA.status, 'starting')
  assert.equal(rtB.status, 'starting')
  assert.equal(rtA.debugPort, 5005)
  assert.equal(rtB.debugPort, 5007)
  assert.ok(rtB.logs.some(line => line.includes('5007')))
  assert.match(commands[1].env.MAVEN_OPTS, /address=127\.0\.0\.1:5007/)

  // 停掉 A 后重启 B，可优先回收空闲的 5005
  await runner.stop(appA.directory)
  const restartedB = await runner.restart(appB)
  assert.equal(restartedB.debugPort, 5005)
})

test('a pending automatic debug start reserves both application and debug ports', async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  let probing = false
  const { runner, commands } = fixture({
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    portBusy: async port => {
      if (port === 5005 && !probing) {
        probing = true
        entered.resolve()
        await release.promise
      }
      return false
    },
  })
  const starting = runner.start(f9Project, { debug: true, debugPort: 5005, autoDebugPort: true })
  t.after(async () => {
    release.resolve()
    await starting.catch(() => {})
    await runner.dispose()
  })
  await entered.promise

  const sameAppPort = { ...f9Project, directory: f9Project.directory + '-other' }
  const sameDebugPort = { ...project, directory: project.directory + '-other' }
  const attempts = await Promise.allSettled([
    runner.start(sameAppPort),
    runner.start(sameDebugPort, { debug: true, debugPort: 5005 }),
  ])
  release.resolve()
  const runtime = await starting

  assert.deepEqual(attempts.map(outcome => outcome.status), ['rejected', 'rejected'])
  assert.match(attempts[0].reason.message, /8080（应用端口）/)
  assert.match(attempts[1].reason.message, /5005（调试端口）/)
  assert.equal(runtime.debugPort, 5005)
  assert.equal(commands.length, 1)
})

test('disposing the runner during automatic debug allocation cancels the pending launch', async t => {
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const { runner, commands } = fixture({
    portBusy: async port => {
      if (port === 5005) {
        entered.resolve()
        await release.promise
      }
      return false
    },
  })
  t.after(() => runner.dispose())

  const starting = runner.start(project, { debug: true, autoDebugPort: true })
  await entered.promise
  const pending = runner.status(project.directory)
  const closing = runner.dispose()
  release.resolve()
  await closing

  assert.equal(pending.debugPort, null)
  assert.equal(pending.debugAddress, null)
  assert.equal((await starting).status, 'stopped')
  assert.equal(commands.length, 0)
})

test('explicit port conflicts report owning service name, port kind, and port number', async t => {
  const { runner } = fixture({
    checkLauncher: async () => {},
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
  })
  t.after(() => runner.dispose())

  const appA = {
    ...project,
    directory: 'D:\\workspace\\953\\epoint-web',
    displayName: '953 / epoint-web',
    port: 8380,
    url: 'http://localhost:8380/epoint-web/',
  }
  const appB = {
    ...f9Project,
    directory: 'D:\\workspace\\aiproject\\epoint-web',
    displayName: 'aiproject / epoint-web',
    port: 8080,
    url: 'http://localhost:8080/epoint-web/',
    maven: { ...f9Project.maven, relatedModules: [] },
  }

  await runner.start(appA, { debug: true, debugPort: 5005 })
  await assert.rejects(
    runner.start(appB, { debug: true, debugPort: 5005, autoDebugPort: false }),
    /953 \/ epoint-web.*正在使用所需端口 5005（调试端口）/,
  )
  await assert.rejects(
    runner.start({ ...appB, port: 8380, url: 'http://localhost:8380/epoint-web/' }, { debug: false }),
    /953 \/ epoint-web.*正在使用所需端口 8380（应用端口）/,
  )
})

test('F10 launch uses the global manual script and honors workspace discovery before PATH fallback', async t => {
  const manual = 'E:\\configured tools\\gradle.cmd'
  const detected = 'E:\\workspace tools\\gradle.bat'
  let globalLauncher = manual
  let globalSource = 'manual'
  const { runner, commands } = fixture({
    getEnvironment: async () => ({
      resolved: { f10: { gradleLauncher: { source: globalSource } } },
      effective: { f10: { gradleLauncher: globalLauncher } },
    }),
  })
  t.after(() => runner.dispose())

  await runner.start({ ...project, f10: { toolchain: { gradleLauncher: 'gradlew.bat', gradleSource: 'wrapper' } } })
  assert.ok(commands[0].argv.includes(manual))
  await runner.stop(project.directory)

  globalLauncher = 'gradle.bat'
  globalSource = 'auto'
  await runner.start({ ...project, f10: { toolchain: { gradleLauncher: detected, gradleSource: 'workspace' } } })
  assert.ok(commands[1].argv.includes(detected))
})

test('tracks structured startup stages, per-module F9 subSteps, failure locking, and persists timingsStore', async t => {
  const storeDir = await mkdtemp(join(tmpdir(), 'dsh-timings-'))
  t.after(() => rm(storeDir, { recursive: true, force: true }))
  const timingsPath = join(storeDir, 'timings.json')
  const store = createTimingsStore({ filePath: timingsPath })

  const modProject = {
    ...f9Project,
    directory: join(storeDir, 'f9-web'),
    maven: {
      hasSpringBoot: true,
      parentAggregator: null,
      relatedModules: [
        { name: 'api', artifactId: 'mod-api', packaging: 'jar', directory: join(storeDir, 'api') },
        { name: 'svc', artifactId: 'mod-svc', packaging: 'jar', directory: join(storeDir, 'svc') },
      ],
      toolchain: f9Toolchain,
    },
  }

  let prebuildExit = 0
  const { runner, processes } = fixture({
    timingsStore: store,
    httpReady: async () => true,
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(code) { output.end(); exit({ exitCode: code }) },
        async signalForeground() { child.signals++; child.exit(130) },
        async terminate() { child.forced++; child.exit(1) },
      }
      processes.push(child)
      if (spec.argv.includes('install')) {
        setTimeout(() => child.exit(prebuildExit), 15)
      }
      return child
    },
  })
  t.after(() => runner.dispose())

  // F9 启动含 2 个模块同步 + 容器就绪 -> 应完整记录阶段与持久化耗时
  await runner.start(modProject, { syncModules: true })
  const stBooting = runner.status(modProject.directory)
  assert.equal(stBooting.stages.find(s => s.id === 'pre')?.status, 'ok')
  const syncStage = stBooting.stages.find(s => s.id === 'sync')
  assert.equal(syncStage?.status, 'ok')
  assert.equal(syncStage?.subSteps?.length, 2)
  assert.equal(syncStage.subSteps[0].label, 'mod-api')
  assert.equal(syncStage.subSteps[1].status, 'ok')
  assert.equal(stBooting.stages.find(s => s.id === 'boot')?.status, 'running')

  processes.at(-1).output.write('Started FrameWebApplication in 1.1 seconds\n')
  await tick()
  await new Promise(resolve => setTimeout(resolve, 40))

  const stReady = runner.status(modProject.directory)
  assert.equal(stReady.status, 'running')
  assert.equal(typeof stReady.readyDurationMs, 'number')
  assert.equal(stReady.stages.every(s => s.status === 'ok'), true)
  assert.ok(stReady.lastTiming?.runCount === 1)
  assert.equal(stReady.lastTiming?.lastDurationMs, stReady.readyDurationMs)

  // 从新建的 store 实例读取硬盘持久化的 timings.json（高负载下异步落盘可能超过 40ms）
  let loaded = {}
  for (let i = 0; i < 50; i++) {
    const reloadedStore = createTimingsStore({ filePath: timingsPath })
    const [first, concurrentlyLoaded] = await Promise.all([reloadedStore.load(), reloadedStore.load()])
    assert.deepEqual(concurrentlyLoaded, first)
    loaded = first
    if (loaded[modProject.directory]) break
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.equal(loaded[modProject.directory]?.lastDurationMs, stReady.readyDurationMs)
  assert.ok(loaded[modProject.directory]?.lastStages?.length >= 3)

  await runner.stop(modProject.directory)

  // F10 阶段与模块失败阶段验证
  const f10Dir = join(storeDir, 'f10-app')
  const f10App = { ...project, directory: f10Dir }
  await runner.start(f10App)
  assert.equal(runner.status(f10Dir).stages.find(s => s.id === 'gradle')?.status, 'running')
  processes.at(-1).output.write('Starting FrameEsfApplication using Java 21\n')
  await tick()
  assert.equal(runner.status(f10Dir).stages.find(s => s.id === 'gradle')?.status, 'ok')
  assert.equal(runner.status(f10Dir).stages.find(s => s.id === 'boot')?.status, 'running')
  processes.at(-1).output.write('Started FrameEsfApplication in 0.8 seconds\n')
  await tick()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(runner.status(f10Dir).status, 'running')
  assert.equal(runner.status(f10Dir).stages.find(s => s.id === 'ready')?.status, 'ok')
  await runner.stop(f10Dir)

  // 预构建模块失败时锁定 failed 阶段
  prebuildExit = 1
  const failStatus = await runner.start(modProject, { syncModules: true })
  assert.equal(failStatus.status, 'failed')
  const failedSync = failStatus.stages.find(s => s.id === 'sync')
  assert.equal(failedSync?.status, 'failed')
  assert.equal(failedSync?.subSteps?.[0]?.status, 'failed')
})

function f9StartupFixture(t, options = {}) {
  const model = fixture({
    checkMavenLauncher: async () => {}, checkJavaHome: async () => {}, checkFileExists: async () => {},
    ...options,
  })
  t.after(() => model.runner.dispose())
  return model
}

test('F9 keeps a failed context failed even if Tomcat listens and an earlier check succeeds late', async t => {
  const pending = Promise.withResolvers()
  const store = createTimingsStore()
  const { runner, processes } = f9StartupFixture(t, { timingsStore: store, httpReady: () => pending.promise })
  await runner.start(f9Project)
  const child = processes[0]
  child.output.write('[INFO] Running war on http://localhost:8080/epoint-web\n')
  child.output.write('Caused by: java.lang.NoClassDefFoundError: demo/OldAction$1\nCaused by: java.lang.ClassNotFoundException: demo.OldAction$1\n')
  child.output.write('#### 20261222 | org.springframework.boot.SpringApplication.reportFailure | ERROR | Application run failed\n')
  child.output.write('严重: Context [/epoint-web] startup failed due to previous errors\n信息: Starting ProtocolHandler ["http-bio-8080"]\n')
  pending.resolve(true)
  await tick()
  const state = runner.status(f9Project.directory)
  assert.equal(state.status, 'failed')
  assert.equal(state.active, true)
  assert.match(state.error, /找不到类 demo\.OldAction\$1/)
  assert.equal(state.readyAtMs, null)
  assert.equal(state.stages.find(stage => stage.id === 'boot').status, 'failed')
  assert.equal(state.recentEvents.some(e => e.text.startsWith('已就绪')), false)
  assert.equal(store.get(f9Project.directory), null)
  child.exit(0)
  await tick()
  const ended = runner.status(f9Project.directory)
  assert.equal(ended.status, 'failed')
  assert.equal(ended.active, false)
  assert.match(ended.error, /demo\.OldAction\$1/)
})

test('F9 distinguishes fatal startup messages from unrelated errors and can stop a failed JVM', async t => {
  const { runner, processes } = f9StartupFixture(t, { httpReady: async () => true })
  await runner.start(f9Project)
  processes[0].output.write('JRebel: ERROR cannot process class\n严重: Context [/other] startup failed due to previous errors\n')
  assert.equal(runner.status(f9Project.directory).status, 'starting')
  processes[0].output.write('SEVERE: Context [/epoint-web] startup failed due to previous errors\nServer startup in 9000 ms\n')
  await tick()
  assert.equal(runner.status(f9Project.directory).status, 'failed')
  assert.equal((await runner.stop(f9Project.directory)).status, 'stopped')
  await runner.start(f9Project)
  processes[1].output.write('ERROR org.springframework.boot.SpringApplication - Application run failed\nCaused by: java.sql.SQLException: database unavailable\n')
  assert.match(runner.status(f9Project.directory).error, /database unavailable/)
  processes[1].exit(1)
  await tick()
  assert.match(runner.status(f9Project.directory).error, /database unavailable/)
})

test('F9 refuses 404 and 500 even after ProtocolHandler and accepts a working context', async t => {
  let code = 404
  const server = createServer((_req, res) => { res.writeHead(code); res.end() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const port = server.address().port
  const app = { ...f9Project, port, url: 'http://localhost:' + port + '/epoint-web/' }
  const { runner, processes } = f9StartupFixture(t)
  await runner.start(app)
  const output = processes[0].output
  for (const [status, line] of [[404, 'Running war on ' + app.url], [500, 'Starting ProtocolHandler http-bio']]) {
    code = status
    output.write(line + '\n')
    await once(server, 'request')
    await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(runner.list()[0].status, 'starting')
  }
  code = 200
  runner.status(app.directory)
  await once(server, 'request')
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(runner.status(app.directory).status, 'running')
})

test('F9 only rebuilds the Web project for an orphaned compiler input, before launching the JVM', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'f9 stale '))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const src = join(directory, 'src', 'main', 'java', 'demo')
  const classes = join(directory, 'target', 'classes', 'demo')
  const compiler = join(directory, 'target', 'maven-status', 'maven-compiler-plugin', 'compile', 'default-compile')
  for (const path of [src, classes, compiler]) await mkdir(path, { recursive: true })
  await writeFile(join(src, 'Live.java'), 'class Live {}')
  for (const name of ['Live', 'Old', 'Generated']) await writeFile(join(classes, name + '.class'), 'class')
  const list = join(compiler, 'inputFiles.lst')
  const entries = [join(src, 'Live.java'), join(src, 'Gone.java'), join(directory, 'generated', 'demo', 'Generated.java')]
  await writeFile(list, entries.join('\r\n'))
  const app = { ...f9Project, directory }
  const { runner, commands, processes } = f9StartupFixture(t)
  await runner.start(app)
  assert.equal(commands.length, 1)
  assert.ok(commands[0].argv.includes('tomcat7:run'))
  await runner.stop(directory)
  await writeFile(list, [...entries, join(src, 'Old.java')].join('\r\n'))
  const start = runner.start(app, { profile: 'micro', debug: true, syncModules: false })
  await waitForProcess(2)
  assert.deepEqual(commands[1].argv.slice(-2), ['clean', 'compile'])
  assert.ok(commands[1].argv.includes('-N'))
  assert.ok(commands[1].argv.includes('-Pmicro'))
  assert.equal(commands[1].cwd, directory)
  assert.doesNotMatch(commands[1].env.MAVEN_OPTS, /jdwp|jrebel/i)
  processes[1].exit(0)
  await start
  assert.ok(commands[2].argv.includes('tomcat7:run'))
  assert.match(commands[2].env.MAVEN_OPTS, /jdwp/)
  assert.match(runner.status(directory, true).logs.join('\n'), /Old\.java/)
  await runner.stop(directory)
  const failed = runner.start(app)
  await waitForProcess(4)
  processes[3].exit(1)
  assert.equal((await failed).status, 'failed')
  assert.equal(commands.length, 4)

  async function waitForProcess(count) {
    for (let i = 0; processes.length < count && i < 200; i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(processes.length, count)
  }
})

test('F9 does not mark running on early TCP bind before HTTP/ProtocolHandler ready and keeps previousTiming snapshot', async t => {
  const store = createTimingsStore()
  let httpOk = false
  const { runner, processes } = fixture({
    timingsStore: store,
    checkMavenLauncher: async () => {},
    checkJavaHome: async () => {},
    checkFileExists: async () => {},
    listening: async () => true,
    httpReady: async () => httpOk,
    async spawnTerminal(spec) {
      const output = new PassThrough()
      let exit
      const done = new Promise(resolve => { exit = resolve })
      const child = {
        output, done, signals: 0, forced: 0,
        exit(code) { output.end(); exit({ exitCode: code }) },
        async signalForeground() { child.signals++; child.exit(130) },
        async terminate() { child.forced++; child.exit(1) },
      }
      processes.push(child)
      if (spec.argv.includes('install')) {
        setImmediate(() => child.exit(0))
      }
      return child
    },
  })
  t.after(() => runner.dispose())

  const reactorProj = {
    ...f9Project,
    directory: 'D:\\ws\\aicode\\epoint-web',
    maven: {
      hasSpringBoot: false,
      parentAggregator: { name: 'epoint-aicode-parent', directory: 'D:\\ws\\aicode', moduleArgs: ['aicode-api', 'aicode-action'] },
      relatedModules: [
        { name: 'epoint-aicode-parent', artifactId: 'epoint-aicode-parent', packaging: 'pom', directory: 'D:\\ws\\aicode' },
        { name: 'aicode-api', artifactId: 'aicode-api', packaging: 'jar', directory: 'D:\\ws\\aicode\\aicode-api' },
        { name: 'aicode-action', artifactId: 'aicode-action', packaging: 'jar', directory: 'D:\\ws\\aicode\\aicode-action' },
      ],
      toolchain: f9Toolchain,
    },
  }

  await runner.start(reactorProj, { syncModules: true })
  const st1 = runner.status(reactorProj.directory)
  assert.deepEqual(st1.stages.find(s => s.id === 'sync')?.subSteps?.map(s => s.label), ['安装父 POM', '编译 2 个源码模块'])
  assert.equal(st1.stages.find(s => s.id === 'ready')?.label, '服务启动成功')

  // Tomcat 一开始打印 Running war on 并绑定端口，但应用初始化未完成（httpReady=false）时必须保持 starting
  processes.at(-1).output.write('[INFO] Running war on http://localhost:8080/epoint-web\n')
  await tick()
  assert.equal(runner.status(reactorProj.directory).status, 'starting')
  assert.equal(runner.status(reactorProj.directory).readyDurationMs, null)

  // Tomcat 已开启端口也必须等应用自身通过 HTTP 检查。
  processes.at(-1).output.write('INFO: Starting ProtocolHandler ["http-bio-8080"]\n')
  await tick()
  assert.equal(runner.status(reactorProj.directory).status, 'starting')
  httpOk = true
  await tick()
  runner.status(reactorProj.directory)
  await new Promise(resolve => setTimeout(resolve, 25))
  const firstReady = runner.status(reactorProj.directory)
  assert.equal(firstReady.status, 'running')
  assert.equal(firstReady.previousTiming, null)
  const firstDuration = firstReady.readyDurationMs
  assert.equal(typeof firstDuration, 'number')

  // 第二次启动并就绪后，previousTiming 应保持第一次的记录，而不是被本次覆盖
  await runner.stop(reactorProj.directory)
  httpOk = true
  await new Promise(resolve => setTimeout(resolve, 15))
  await runner.start(reactorProj, { syncModules: true })
  processes.at(-1).output.write('[INFO] Running war on http://localhost:8080/epoint-web\n')
  await tick()
  await new Promise(resolve => setTimeout(resolve, 25))
  const secondReady = runner.status(reactorProj.directory)
  assert.equal(secondReady.status, 'running')
  assert.equal(secondReady.previousTiming?.lastDurationMs, firstDuration)
})

test('runner fails loudly on invalid port diagnostics unless explicitly overridden, and restartFrontend respects port overrides', async t => {
  const { runner, commands } = fixture({ checkFrontendLauncher: async () => {} })
  t.after(() => runner.dispose())

  const brokenFrontend = {
    framework: 'frontend',
    directory: 'D:\\ws\\broken-fe',
    name: 'broken-fe',
    port: null,
    portDiagnostic: '前端启动参数 --port 声明了无效端口 "99999"（合法范围 1-65535）',
    basePath: '/',
    url: null,
    web: { packageManager: 'pnpm', launcher: 'pnpm.cmd', devScript: 'dev', bundler: 'vite' },
  }
  await assert.rejects(runner.start(brokenFrontend), /99999/)
  assert.equal(commands.length, 0)

  // Explicit port override (Priority 1/2) bypasses diagnostic and launches with that port
  await runner.start(brokenFrontend, { port: 5176 })
  assert.deepEqual(commands[0].argv.slice(-4), ['dev', '--port', '5176', '--strictPort'])

  const siblingProj = {
    ...project,
    frontend: {
      directory: 'D:\\ws\\vue-web',
      name: 'vue-web',
      port: 5174,
      basePath: '/epoint-web/home/',
      url: 'http://localhost:5174/epoint-web/home/',
    },
  }
  await runner.startFrontend(siblingProj)
  assert.deepEqual(commands[1].argv.slice(-4), ['dev', '--port', '5174', '--strictPort'])
  await runner.restartFrontend(siblingProj, { port: 5177 })
  assert.deepEqual(commands[2].argv.slice(-4), ['dev', '--port', '5177', '--strictPort'])
})
