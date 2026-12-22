import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { detectF9Toolchain } from '../project.js'
import { inspectEffectiveEnvironment } from '../settings.js'
import { resolveLaunchOptions } from '../launch-options.js'

const project = { framework: 'f9', profiles: ['dev', 'qa'], maven: { toolchain: { javaHome: 'project' } } }
const group = { f9: { javaHome: 'group', moduleSyncMode: 'parallel', jvmMemoryOptions: '-Xmx1g' } }
const appPrefs = { javaHome: 'app', startupProfile: 'dev', syncModules: false, jrebel: false, jvmMemoryOptions: '' }
const resolve = extra => resolveLaunchOptions({ project, action: 'start', group, appPrefs, defaultDebugPort: 5008, ...extra })

test('请求、应用、组依次优先，项目、本机全局和自动探测交给 runner，保留明确空值', () => {
  const opts = resolve({ request: { javaHome: 'request', profile: 'qa' } })
  assert.equal(opts.javaHome, 'request')
  assert.equal(opts.profile, 'qa')
  assert.equal(opts.moduleSyncMode, 'parallel')
  assert.equal(opts.jvmMemoryOptions, '')
  assert.equal(opts.syncModules, false)
  assert.equal(opts.jrebel, false)
  assert.equal(resolve().javaHome, 'app')
  assert.equal(resolve({ appPrefs: {} }).javaHome, 'group')
  assert.equal(resolve({ appPrefs: {}, group: {} }).javaHome, undefined)
  assert.equal(resolve({ appPrefs: { jvmMemoryOptions: undefined } }).jvmMemoryOptions, '-Xmx1g')
  assert.equal(resolve({ appPrefs: {}, request: { jvmMemoryOptions: '' } }).jvmMemoryOptions, '')
  assert.equal(resolve({ request: { syncModules: true } }).syncModules, true)
  assert.equal(resolve({ request: { moduleSyncMode: 'legacy' } }).moduleSyncMode, 'legacy')
  assert.equal(resolve({ project: { framework: 'f10' } }).javaHome, undefined)
})

test('未覆盖时由原工具链验证 .devflow、本机全局、自动检测的顺序', async t => {
  const root = await mkdtemp(join(tmpdir(), 'launch paths-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const [local, global, detected] = ['local JDK', 'global JDK', 'detected JDK'].map(name => join(root, name))
  for (const dir of [local, global, detected]) {
    await mkdir(join(dir, 'bin'), { recursive: true })
    await writeFile(join(dir, 'bin', 'java.exe'), '')
    await writeFile(join(dir, 'release'), 'JAVA_VERSION="1.8.0_402"')
  }
  const env = { F9_JAVA_HOME: detected, USERPROFILE: root }
  const check = async (manual, expected) => {
    const environment = await inspectEffectiveEnvironment({ f9: { javaHome: manual } }, { env })
    const toolchain = await detectF9Toolchain(root, root, environment)
    const project = { framework: 'f9', maven: { toolchain } }
    assert.equal(resolveLaunchOptions({ project, action: 'start' }).javaHome, undefined)
    assert.equal(project.maven.toolchain.javaHome, expected)
  }
  await check('', detected)
  await check(global, global)
  await mkdir(join(root, '.devflow'))
  await writeFile(join(root, '.devflow', 'local.json'), JSON.stringify({ javaHome: local }))
  await check(global, local)
})

test('解锁跟随默认端口，锁定使用合法覆盖，显式本次端口优先', () => {
  const appPrefs = { debugEnabled: true, debugPort: 5100, customDebugPort: true }
  const opts = resolve({ appPrefs })
  assert.equal(opts.debug, true)
  assert.equal(opts.debugPort, 5100)
  assert.equal(opts.autoDebugPort, false)
  const unlocked = resolve({ appPrefs: { ...appPrefs, customDebugPort: false } })
  assert.equal(unlocked.debugPort, 5008)
  assert.equal(unlocked.autoDebugPort, true)
  assert.equal(resolve({ appPrefs, request: { debugPort: 5200 } }).debugPort, 5200)
  assert.equal(resolve({ appPrefs, request: { debug: false } }).debug, false)
  const frontend = { project: { framework: 'frontend', port: 5173 }, appPrefs: { frontendPort: 3000, customFrontendPort: true } }
  assert.deepEqual(resolve(frontend), { port: 3000 })
  assert.equal(resolve({ ...frontend, request: { port: 3010 } }).port, 3010)
  assert.equal(resolve({ ...frontend, appPrefs: { frontendPort: 3000, customFrontendPort: false } }).port, undefined)
  assert.equal(resolve({ ...frontend, appPrefs: { frontendPort: 65536, customFrontendPort: true } }).port, undefined)
})

test('重启留给运行实例，构建使用当前 Profile，单次参数不从偏好恢复', () => {
  const runtime = { active: true, selectedProfile: 'qa' }
  assert.deepEqual(resolve({ action: 'restart', runtime }), {})
  assert.deepEqual(resolve({ action: 'restart', runtime, request: { debug: false, jvmMemoryOptions: '' } }), { debug: false, jvmMemoryOptions: '' })
  for (const action of ['sync-modules', 'clean-modules']) {
    assert.equal(resolve({ action, runtime }).profile, 'qa')
    assert.equal(resolve({ action, runtime, request: { profile: 'dev' } }).profile, 'dev')
    assert.equal(resolve({ action }).profile, 'dev')
  }
  const opts = resolve({ appPrefs: { debugSuspend: true, updateSnapshots: true, customVisitPath: '/custom' } })
  assert.equal(opts.debugSuspend, false)
  assert.equal(opts.updateSnapshots, undefined)
  assert.equal(opts.customVisitPath, undefined)
  assert.equal(resolve({ request: { updateSnapshots: true } }).updateSnapshots, true)
  assert.equal(resolve({ action: 'debug' }).debugSuspend, true)
})

test('MCP 只使用有效 Profile，不挂起，不让访问路径影响探针', () => {
  const action = 'mcp-prepare'
  const options = resolve({ action, appPrefs: { ...appPrefs, customVisitPath: '/custom', debugEnabled: true } })
  assert.equal(options.profile, 'dev')
  assert.equal(options.debugSuspend, false)
  assert.equal(options.syncModules, false)
  assert.equal(options.customVisitPath, undefined)
  assert.equal(resolve({ action, appPrefs: {} }).syncModules, true)
  assert.equal(resolve({ action, appPrefs: { startupProfile: 'gone' } }).profile, undefined)
  assert.equal(resolve({ action, request: { profile: 'qa' } }).profile, 'qa')
})
