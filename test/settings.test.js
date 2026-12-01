import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  createSettingsStore,
  extractJavaHomeFromLauncher,
  inspectEffectiveEnvironment,
  inspectJavaHome,
  validateSettingsBeforeSave,
} from '../settings.js'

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

  await mkdir(join(jdk21Dir, 'bin'), { recursive: true })
  await mkdir(join(mvnDir, 'bin'), { recursive: true })
  await mkdir(join(mvnDir, 'conf'), { recursive: true })
  await writeFile(join(jdk21Dir, 'bin', 'java.exe'), '')
  await writeFile(join(jdk21Dir, 'release'), 'JAVA_VERSION="21.0.9"\n')
  await writeFile(launcherPath, '@echo off\r\nset "JAVA_HOME=%~dp0Java\\jdk-21.0.9"\r\n')
  await writeFile(join(mvnDir, 'bin', 'mvn.cmd'), '@echo off\r\n')
  await writeFile(join(mvnDir, 'conf', 'settings.xml'), '<settings/>\r\n')

  const extracted = await extractJavaHomeFromLauncher(launcherPath)
  assert.equal(extracted, jdk21Dir)

  const store = createSettingsStore({
    filePath: settingsPath,
    env: { PATH: '', JAVA_HOME: '', MAVEN_HOME: '' },
  })

  await store.save({
    f10: { gradleLauncher: launcherPath },
    f9: { mavenBin: join(mvnDir, 'bin', 'mvn.cmd') },
    defaults: { debugPort: 5010 },
  })

  const freshStore = createSettingsStore({
    filePath: settingsPath,
    env: { PATH: '', JAVA_HOME: '', MAVEN_HOME: '' },
  })
  const view = await freshStore.inspect({ forceRefresh: true })
  assert.equal(view.resolved.f10.gradleLauncher.status, 'manual')
  assert.equal(view.effective.f10.gradleLauncher, launcherPath)
  // F10 仅填写 gradleLauncher 后，可自动从脚本中解析出配套 JDK 21
  assert.equal(view.resolved.f10.javaHome.status, 'auto')
  assert.equal(view.effective.f10.javaHome, jdk21Dir)
  assert.equal(view.effective.f9.mavenBin, join(mvnDir, 'bin', 'mvn.cmd'))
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
