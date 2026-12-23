import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createSettingsStore,
  normalizeSettings,
  detectMachineEnvironment,
  extractJavaHomeFromLauncher,
  inspectEffectiveEnvironment,
  inspectJavaHome,
  scanShallowToolCandidates,
  validateSettingsBeforeSave,
} from '../settings.js'

test('保持运行默认关闭，旧客户端保存时保留显式开启和独立 Node 路径', async t => {
  const root = await mkdtemp(join(tmpdir(), 'runner defaults-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const store = createSettingsStore({ filePath: join(root, 'settings.json') })
  assert.equal((await store.load()).defaults.keepRunningOnExit, false)
  await store.save({ defaults: { keepRunningOnExit: true, nodePath: process.execPath } }, { validate: false })
  const saved = await store.save({ defaults: { debugPort: 5555 } }, { validate: false })
  assert.deepEqual(saved.defaults, { debugPort: 5555, keepRunningOnExit: true, nodePath: process.execPath })
  const disabled = await store.save({ defaults: { keepRunningOnExit: false } }, { validate: false })
  assert.equal(disabled.defaults.keepRunningOnExit, false)

  // patchDefaults 只改默认开关，不清空用户已填的其他工具路径
  await store.save({ f10: { gradleLauncher: 'C:\\tools\\gradle21.cmd' }, defaults: { debugPort: 5666, keepRunningOnExit: false, nodePath: process.execPath } }, { validate: false })
  const patched = await store.patchDefaults({ keepRunningOnExit: true })
  assert.equal(patched.defaults.keepRunningOnExit, true)
  assert.equal(patched.defaults.debugPort, 5666)
  assert.equal(patched.defaults.nodePath, process.execPath)
  assert.equal(patched.f10.gradleLauncher, 'C:\\tools\\gradle21.cmd')
})

test('项目组按 Windows 路径去重，分次保存及旧版全局保存都保留启动配置', async t => {
  const root = await mkdtemp(join(tmpdir(), 'group tools-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = join(root, 'settings.json')
  const store = createSettingsStore({ filePath, env: { PATH: root } })
  assert.deepEqual(normalizeSettings({}).groups, {})
  const startup = {
    edges: [{ from: ' "A" ', to: ' B ' }, { from: 'a/', to: 'b' }],
    stages: [['A', '', 'a/'], ['B', 'A']], disabled: ['B', 'b', ''],
    appOptions: { A: { probe: { path: '/ok', method: 'GET', expect: 'yes' }, skipJars: ['a.jar', 'a.jar'] } },
  }
  await store.saveGroup(' "C:/Work/Group/" ', { startup })
  await mkdir(join(root, 'bin'))
  await writeFile(join(root, 'bin/java.exe'), '')
  await writeFile(join(root, 'release'), 'JAVA_VERSION="1.8.0_301"')
  await writeFile(join(root, 'mvn.cmd'), '')
  await store.saveGroup('C:\\Work\\Group', { f9: { javaHome: root, mavenBin: 'mvn.cmd', moduleSyncMode: 'parallel', jvmMemoryOptions: '-Xmx512m' } })
  await store.save({ defaults: { debugPort: 6006 } })
  const saved = await createSettingsStore({ filePath }).load()
  const group = saved.groups['c:\\work\\group']
  assert.deepEqual(group.startup.edges, [{ from: 'A', to: 'B' }])
  assert.deepEqual(group.startup.stages, [['A'], ['B']])
  assert.deepEqual(group.startup.disabled, ['B'])
  assert.deepEqual(group.startup.appOptions.A.skipJars, ['a.jar'])
  assert.equal(group.f9.moduleSyncMode, 'parallel')
  assert.equal(group.f9.javaHome, root)
  for (const f9 of [{ javaHome: join(root, 'missing') }, { mavenBin: root }, { jrebelJar: root },
    { mavenSettings: root }, { moduleSyncMode: 'fast' }, { jvmMemoryOptions: '-javaagent:a' }]) {
    await assert.rejects(store.saveGroup(root, { f9 }))
  }
  for (const entry of [{ probe: { path: '//host' } }, { skipJars: ['../a.jar'] }]) {
    await assert.rejects(store.saveGroup(root, { startup: { appOptions: { A: entry } } }))
  }
})

test('旧组配置默认无连线，拒绝无效端点、自环和间接循环', () => {
  const normalize = edges => normalizeSettings({ groups: { g: { startup: { edges } } } }).groups.g.startup
  assert.deepEqual(normalize().edges, [])
  for (const edges of [null, {}, 'bad', [null], [[]], [{ from: 1, to: 'B' }], [{ from: 'A', to: ' "" ' }]]) {
    assert.throws(() => normalize(edges), /启动连线配置无效/)
  }
  assert.throws(() => normalize([{ from: 'A/b', to: 'a\\B/' }]), /不能将应用连接到自身/)
  assert.throws(() => normalize([{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }, { from: 'C', to: 'a/' }]), /启动依赖存在循环/)
})

test('discovers tools and a matching JRebel agent from a relocated Windows installation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-settings-portable-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const eclipse = join(root, 'Portable Tools', 'Eclipse')
  const javaHome = join(eclipse, 'jdk8')
  const mvnBin = join(eclipse, 'maven', 'bin')
  const gradleBin = join(root, 'Gradle', 'bin')
  const jrebel = join(eclipse, 'plugins', 'org.zeroturnaround.eclipse.embedder_2024', 'jrebel')
  const javaBin = join(javaHome, 'bin')
  await Promise.all([javaBin, mvnBin, gradleBin, join(jrebel, 'lib')].map(dir => mkdir(dir, { recursive: true })))
  const x64 = Buffer.alloc(70)
  x64.write('MZ')
  x64.writeUInt32LE(64, 0x3c)
  x64.write('PE\0\0', 64)
  x64.writeUInt16LE(0x8664, 68)
  await Promise.all([
    writeFile(join(javaBin, 'java.exe'), x64),
    writeFile(join(javaHome, 'release'), 'JAVA_VERSION="1.8.0_401"\n'),
    writeFile(join(mvnBin, 'mvn.cmd'), ''),
    writeFile(join(gradleBin, 'gradle.bat'), ''),
    writeFile(join(eclipse, 'eclipse.exe'), ''),
    writeFile(join(jrebel, 'lib', 'jrebel64.dll'), x64),
  ])
  const PATH = [javaBin, mvnBin, gradleBin, eclipse].join(';')
  const found = await detectMachineEnvironment({ env: { PATH }, forceRefresh: true })
  assert.equal(found.f9.javaHome, javaHome)
  assert.equal(found.f9.mavenBin, join(mvnBin, 'mvn.cmd'))
  assert.equal(found.f10.gradleLauncher, join(gradleBin, 'gradle.bat'))
  assert.equal(found.f9.jrebelJar, join(jrebel, 'lib', 'jrebel64.dll'))

  // The explicit path works even when Eclipse itself is not on PATH.
  const customAgentPath = join(root, 'custom-agent.dll')
  await writeFile(customAgentPath, x64)
  const explicit = await detectMachineEnvironment({ env: { JREBEL_JAR: customAgentPath, JAVA_HOME: javaHome }, forceRefresh: true })
  assert.equal(explicit.f9.jrebelJar, customAgentPath)
})

test('inspectJavaHome detects JDK major versions and never mistakes JDK 8 JAVA_HOME for F10 JDK 21', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-settings-jdk-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const jdk8Dir = join(root, 'jdk1.8.0_401')
  const jdk21Dir = join(root, 'jdk-21.0.5')
  await mkdir(join(jdk8Dir, 'bin'), { recursive: true })
  await mkdir(join(jdk21Dir, 'bin'), { recursive: true })
  await writeFile(join(jdk8Dir, 'bin', 'java.exe'), '')
  await writeFile(join(jdk8Dir, 'release'), 'JAVA_VERSION="1.8.0_401"\n')
  await writeFile(join(jdk21Dir, 'bin', 'java.exe'), '')
  await writeFile(join(jdk21Dir, 'bin', 'jdb.exe'), '')
  await writeFile(join(jdk21Dir, 'release'), 'JAVA_VERSION="21.0.5"\n')

  const info8 = await inspectJavaHome(jdk8Dir, { runVersionProbe: false })
  assert.equal(info8.valid, true)
  assert.equal(info8.major, 8)

  const info21 = await inspectJavaHome(jdk21Dir, { runVersionProbe: false })
  assert.equal(info21.valid, true)
  assert.equal(info21.major, 21)
  assert.equal(info21.hasJdb, true)

  // 即使系统默认 JAVA_HOME 是 JDK 8，若配置了 f10.javaHome 为 JDK 8 应被校验拦截
  await assert.rejects(
    validateSettingsBeforeSave({ f10: { javaHome: jdk8Dir } }, { env: { JAVA_HOME: jdk8Dir } }),
    /要求 JDK 21/,
  )

  // 当系统 JAVA_HOME=jdk8Dir 且显式清空、环境变量无 JAVA21_HOME 时，F10 探测不应误抓 JDK 8
  const inspected = await inspectEffectiveEnvironment({}, {
    forceRefresh: true,
    env: { JAVA_HOME: jdk8Dir, PATH: '' },
  })
  assert.notEqual(inspected.effective.f10.javaHome, jdk8Dir)
  assert.equal(inspected.resolved.f9.javaHome.value.toLowerCase(), jdk8Dir.toLowerCase())
})

test('extractJavaHomeFromLauncher resolves %~dp0 and settingsStore persists manual overrides & clears back to auto', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-settings-store-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const jdk21Dir = join(root, 'Java', 'jdk-21.0.9')
  const launcherPath = join(root, 'custom-gradle21.cmd')
  const mvnDir = join(root, 'apache-maven-3.9.6')
  const settingsPath = join(root, 'settings.json')
  const installSettings = join(mvnDir, 'conf', 'settings.xml')
  const userHome = join(root, 'user')
  const userSettings = join(userHome, '.m2', 'settings.xml')
  const env = { PATH: join(mvnDir, 'bin'), JAVA_HOME: '', MAVEN_HOME: '', USERPROFILE: userHome }

  await mkdir(join(jdk21Dir, 'bin'), { recursive: true })
  await mkdir(join(mvnDir, 'bin'), { recursive: true })
  await mkdir(join(mvnDir, 'conf'), { recursive: true })
  await writeFile(join(jdk21Dir, 'bin', 'java.exe'), '')
  await writeFile(join(jdk21Dir, 'release'), 'JAVA_VERSION="21.0.9"\n')
  await writeFile(launcherPath, '@echo off\r\nset "JAVA_HOME=%~dp0Java\\jdk-21.0.9"\r\n')
  await writeFile(join(mvnDir, 'bin', 'mvn.cmd'), '@echo off\r\n')
  await writeFile(installSettings, '<settings/>\r\n')
  await mkdir(join(userHome, '.m2'), { recursive: true })
  await writeFile(userSettings, '<settings/>\r\n')

  const extracted = await extractJavaHomeFromLauncher(launcherPath)
  assert.equal(extracted, jdk21Dir)

  const store = createSettingsStore({
    filePath: settingsPath,
    env,
  })

  await store.save({
    f10: { gradleLauncher: launcherPath },
    f9: { mavenBin: join(mvnDir, 'bin', 'mvn.cmd') },
    defaults: { debugPort: 5010 },
  })

  const freshStore = createSettingsStore({
    filePath: settingsPath,
    env,
  })
  const view = await freshStore.inspect({ forceRefresh: true })
  assert.equal(view.resolved.f10.gradleLauncher.status, 'manual')
  assert.equal(view.effective.f10.gradleLauncher, launcherPath)
  // F10 仅填写 gradleLauncher 后，可自动从脚本中解析出配套 JDK 21
  assert.equal(view.resolved.f10.javaHome.status, 'auto')
  assert.equal(view.effective.f10.javaHome, jdk21Dir)
  assert.equal(view.effective.f9.mavenBin, join(mvnDir, 'bin', 'mvn.cmd'))
  assert.equal(view.detected.f9.mavenSettings, installSettings)
  assert.equal(view.resolved.f9.mavenSettings.status, 'optional-empty')
  assert.equal(view.resolved.f9.mavenSettings.detected, '')
  assert.equal(view.effective.f9.mavenSettings, '')
  assert.equal((await inspectEffectiveEnvironment({ f9: { mavenSettings: userSettings } }, { env })).effective.f9.mavenSettings, userSettings)
  assert.equal(view.effective.defaults.debugPort, 5010)

  // 保存无效路径应被拦截
  await assert.rejects(
    store.save({ f10: { gradleLauncher: join(root, 'not-exist.cmd') } }),
    /找不到指定的 F10 Gradle 启动脚本/,
  )

  // 置空即可清除手填恢复自动探测
  await store.save({ f10: { gradleLauncher: '' }, defaults: { debugPort: 5005 } })
  const afterReset = await store.inspect({ forceRefresh: true })
  assert.equal(afterReset.settings.f10.gradleLauncher, '')
  assert.equal(afterReset.effective.defaults.debugPort, 5005)
})

test('detectMachineEnvironment probes Gradle/IDE/registry hints without polluting global JDK 8 env', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-settings-hints-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const fakeHome = join(root, 'home')
  const appData = join(fakeHome, 'AppData', 'Roaming')
  const jdk8Dir = join(root, 'jdk1.8.0_60')
  const jdk21ViaProps = join(root, 'portable-jdk21-props')
  const jdk21ViaReg = join(root, 'reg-jdk21')
  const gradleViaVscode = join(root, 'ide-gradle-9')

  await Promise.all([
    mkdir(join(fakeHome, '.gradle'), { recursive: true }),
    mkdir(join(appData, 'Code', 'User'), { recursive: true }),
    mkdir(join(jdk8Dir, 'bin'), { recursive: true }),
    mkdir(join(jdk21ViaProps, 'bin'), { recursive: true }),
    mkdir(join(jdk21ViaReg, 'bin'), { recursive: true }),
    mkdir(join(gradleViaVscode, 'bin'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(jdk8Dir, 'bin', 'java.exe'), ''),
    writeFile(join(jdk8Dir, 'release'), 'JAVA_VERSION="1.8.0_60"\n'),
    writeFile(join(jdk21ViaProps, 'bin', 'java.exe'), ''),
    writeFile(join(jdk21ViaProps, 'release'), 'JAVA_VERSION="21.0.8"\n'),
    writeFile(join(jdk21ViaReg, 'bin', 'java.exe'), ''),
    writeFile(join(jdk21ViaReg, 'release'), 'JAVA_VERSION="21.0.11"\n'),
    writeFile(join(gradleViaVscode, 'bin', 'gradle.bat'), '@echo off\r\n'),
    writeFile(
      join(fakeHome, '.gradle', 'gradle.properties'),
      `org.gradle.java.home=${jdk21ViaProps.replace(/\\/g, '\\\\').replace(/^([a-zA-Z]):/, '$1\\:')}\r\n`,
    ),
    writeFile(
      join(appData, 'Code', 'User', 'settings.json'),
      JSON.stringify({ 'java.import.gradle.home': gradleViaVscode }),
    ),
  ])

  const foundFromHints = await detectMachineEnvironment({
    forceRefresh: true,
    env: { USERPROFILE: fakeHome, APPDATA: appData, JAVA_HOME: jdk8Dir, PATH: '' },
  })
  assert.equal(foundFromHints.f10.gradleLauncher, join(gradleViaVscode, 'bin', 'gradle.bat'))
  assert.equal(foundFromHints.f10.javaHome, jdk21ViaProps)
  assert.equal(foundFromHints.f9.javaHome, jdk8Dir)

  // 当仅通过 Windows JDK 注册表能查到 JDK 21 且全局仍为 JDK 8 时，reg query stub 也可补齐
  const foundFromReg = await detectMachineEnvironment({
    forceRefresh: true,
    env: { USERPROFILE: join(root, 'empty-home'), APPDATA: join(root, 'empty-appdata'), JAVA_HOME: jdk8Dir, PATH: '' },
    execFileFn: async (cmd, args) => {
      if (cmd === 'reg' && args.includes('HKLM\\SOFTWARE\\Eclipse Adoptium\\JDK')) {
        return { stdout: `\r\n    Path    REG_SZ    ${jdk21ViaReg}\r\n`, stderr: '' }
      }
      return { stdout: '', stderr: '' }
    },
  })
  assert.equal(foundFromReg.f10.javaHome, jdk21ViaReg)
  assert.equal(foundFromReg.f9.javaHome, jdk8Dir)
})

test('automatic JDK discovery leaves version execution to manual configuration', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-jdk-metadata-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const javaHome = join(root, 'jdk-21')
  await mkdir(join(javaHome, 'bin'), { recursive: true })
  await writeFile(join(javaHome, 'bin', 'java.exe'), '')

  const originalExecFile = childProcess.execFile
  const probe = t.mock.fn((_file, _args, _options, callback) => {
    callback(null, { stderr: 'java version "21.0.11"', stdout: '' })
  })
  childProcess.execFile = probe
  syncBuiltinESMExports()
  t.after(() => {
    childProcess.execFile = originalExecFile
    syncBuiltinESMExports()
  })
  const { inspectEffectiveEnvironment: inspect } = await import('../settings.js?test-version-probe')
  const env = { JAVA21_HOME: javaHome, PATH: '' }

  const auto = await inspect({}, { env, forceRefresh: true })
  assert.equal(auto.effective.f10.javaHome, '')
  assert.equal(probe.mock.callCount(), 0)

  const manual = await inspect({ f10: { javaHome } }, { env })
  assert.equal(manual.effective.f10.javaHome, javaHome)
  assert.equal(manual.resolved.f10.javaHome.major, 21)
  assert.equal(probe.mock.callCount(), 1)
})

test('scanShallowToolCandidates finds green tool folders shallowly and skips system/deep directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-shallow-scan-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const customDev = join(root, 'MyDevTools')
  const jdk21Dir = join(customDev, 'Java', 'jdk-21.0.11_10')
  const gradleHome = join(customDev, 'gradle-9.5.1')
  const launcher = join(customDev, 'gradle21.cmd')
  const rootLauncher = join(root, 'gradle21.cmd')
  const eclipseDir = join(root, 'MyEclipse')
  const jdk8Dir = join(eclipseDir, 'jdk1.8.0_60')
  const mvnDir = join(eclipseDir, 'apache-maven-3.2.5')
  const skippedWin = join(root, 'Windows')
  const skippedDeep = join(root, 'SomeBigCodebase', 'a', 'b', 'c', 'jdk-21.0.1')

  await Promise.all([
    mkdir(join(jdk21Dir, 'bin'), { recursive: true }),
    mkdir(join(gradleHome, 'bin'), { recursive: true }),
    mkdir(join(jdk8Dir, 'bin'), { recursive: true }),
    mkdir(join(mvnDir, 'bin'), { recursive: true }),
    mkdir(skippedWin, { recursive: true }),
    mkdir(join(skippedDeep, 'bin'), { recursive: true }),
  ])
  await Promise.all([
    writeFile(join(jdk21Dir, 'bin', 'java.exe'), ''),
    writeFile(join(jdk21Dir, 'bin', 'jdb.exe'), ''),
    writeFile(join(jdk21Dir, 'release'), 'JAVA_VERSION="21.0.11"\n'),
    writeFile(join(gradleHome, 'bin', 'gradle.bat'), '@echo off\r\n'),
    writeFile(launcher, '@echo off\r\nset "JAVA_HOME=%~dp0Java\\jdk-21.0.11_10"\r\n'),
    writeFile(rootLauncher, '@echo off\r\n'),
    writeFile(join(jdk8Dir, 'bin', 'java.exe'), ''),
    writeFile(join(jdk8Dir, 'release'), 'JAVA_VERSION="1.8.0_60"\n'),
    writeFile(join(mvnDir, 'bin', 'mvn.bat'), '@echo off\r\n'),
    writeFile(join(skippedWin, 'gradle21.cmd'), '@echo off\r\n'),
    writeFile(join(skippedDeep, 'bin', 'java.exe'), ''),
    writeFile(join(skippedDeep, 'release'), 'JAVA_VERSION="21.0.1"\n'),
  ])

  const scanned = await scanShallowToolCandidates({ roots: [root], env: { PATH: '' } })
  assert.equal(scanned.f10Gradle[0]?.path, launcher)
  assert.equal(scanned.f10Gradle[0]?.deducedJavaHome, jdk21Dir)
  assert.ok(scanned.f10Gradle.some(item => item.path === rootLauncher))
  assert.ok(scanned.f10Gradle.some(item => item.path === join(gradleHome, 'bin', 'gradle.bat')))
  assert.ok(scanned.f10Java21.some(item => item.path === jdk21Dir && item.hasJdb))
  assert.ok(scanned.f9Java8.some(item => item.path === jdk8Dir))
  assert.ok(scanned.f9Maven.some(item => item.path === join(mvnDir, 'bin', 'mvn.bat')))
  // 跳过系统目录和超过深度限制的深层代码目录
  assert.ok(!scanned.f10Gradle.some(item => item.path.startsWith(skippedWin)))
  assert.ok(!scanned.f10Java21.some(item => item.path === skippedDeep))
})
