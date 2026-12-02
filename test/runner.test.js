import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { buildFrontendArguments, buildMavenEnv, createRunner, resolveJrebelJvmOption } from '../runner.js'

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
  const aiProject = {
    ...f9Project,
    maven: {
      ...f9Project.maven,
      toolchain: { ...f9Toolchain, javaHome: jdk64Dir, jrebelJar: dll64 },
      parentAggregator: {
        directory: 'D:\\ws\\epoint-aiproject-parent',
        name: 'epoint-aiproject-parent',
        moduleArgs: ['epoint-aiproject-common', 'epoint-aiproject-api'],
      },
      relatedModules: [
        { name: 'epoint-aiproject-common', artifactId: 'epoint-aiproject-common', packaging: 'jar', directory: 'D:\\ws\\epoint-aiproject-parent\\epoint-aiproject-common' },
        { name: 'epoint-aiproject-api', artifactId: 'epoint-aiproject-api', packaging: 'jar', directory: 'D:\\ws\\epoint-aiproject-parent\\epoint-aiproject-api' },
      ],
    },
  }

  const { runner, commands, processes } = fixture({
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
      commands.push(spec)
      processes.push(child)
      if (spec.argv.includes('install') || spec.argv.includes('compile')) {
        setImmediate(() => child.exit(0))
      }
      return child
    },
  })

  await runner.start(aiProject, { profile: 'micro', debug: true, debugPort: 5007, jrebel: true })
  assert.equal(commands.length, 2)
  assert.equal(commands[0].cwd, 'D:\\ws\\epoint-aiproject-parent')
  assert.ok(commands[0].argv.includes('-pl'))
  assert.ok(commands[0].argv.includes('epoint-aiproject-common,epoint-aiproject-api'))
  assert.doesNotMatch(commands[0].env.MAVEN_OPTS || '', /jdwp|javaagent/)
  assert.equal(commands[0].env.JAVA_TOOL_OPTIONS, undefined)

  assert.equal(commands[1].cwd, aiProject.directory)
  assert.ok(commands[1].argv.includes('-Pmicro'))
  assert.ok(commands[1].argv.includes('tomcat7:run'))
  assert.equal(commands[1].env.JAVA_HOME, jdk64Dir)
  assert.equal(commands[1].env.M2_HOME, 'D:\\maven')
  assert.match(commands[1].env.MAVEN_OPTS, /address=127\.0\.0\.1:5007/)
  assert.ok(commands[1].env.MAVEN_OPTS.includes(`-agentpath:${dll64}`))

  processes[1].output.write('Listening for transport dt_socket at address: 5007\n')
  assert.equal(runner.status(aiProject.directory).status, 'waiting-debugger')
  processes[1].output.write('[INFO] Scanning for projects...\n')
  assert.equal(runner.status(aiProject.directory).status, 'starting')
  processes[1].output.write('JRebel: Directory \'D:\\ws\\classes\' will be monitored for changes.\n')
  processes[1].output.write('Started FrameWebServiceApplication in 5.2 seconds\n')
  await tick()
  assert.equal(runner.status(aiProject.directory).status, 'running')
  assert.equal(runner.status(aiProject.directory).hotloadReady, true)

  // 开启 JRebel 时 hotCompile(classes) 仅执行 compile 而不触发 install
  const compileRes = await runner.hotCompile(aiProject, { mode: 'classes' })
  assert.equal(compileRes.compileState.status, 'ok')
  assert.equal(commands.length, 4)
  assert.ok(commands[2].argv.includes('compile'))
  assert.ok(commands[3].argv.includes('compile'))
  assert.equal(commands[2].argv.includes('install'), false)
  assert.equal(commands[3].argv.includes('install'), false)

  await runner.dispose()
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
    JAVA_TOOL_OPTIONS: `"-agentpath:E:\\Other Tools\\jrebel64.dll" '-agentpath:${customAgent}' -Dapp.name='local test'`,
    _JAVA_OPTIONS: '-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=6000',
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
  assert.equal(prebuild.JAVA_TOOL_OPTIONS, "-Dapp.name='local test'")
  assert.equal(prebuild._JAVA_OPTIONS, '')

  const startup = buildMavenEnv({ javaHome: jdk64Dir, jrebelJar: customAgent, debug: true, debugPort: 5010 })
  assert.ok(startup.MAVEN_OPTS.includes(`"-agentpath:${customAgent}"`))
  assert.equal((startup.MAVEN_OPTS.match(/-agentpath:/gi) || []).length, 1)
  assert.equal(startup.JAVA_TOOL_OPTIONS, "-Dapp.name='local test'")
  assert.match(startup.MAVEN_OPTS, /address=127\.0\.0\.1:5010/)
  assert.equal(startup._JAVA_OPTIONS, '')
  assert.equal(process.env.MAVEN_OPTS, inherited.MAVEN_OPTS)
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
