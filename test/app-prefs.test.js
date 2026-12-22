import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createAppPrefsStore } from '../app-prefs.js'
import { groupKey } from '../settings.js'

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'runner prefs-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const filePath = join(root, 'app-prefs.json')
  const settings = join(root, 'settings.json')
  await writeFile(settings, '{}')
  const project = { directory: join(root, 'My App'), framework: 'f9', profiles: ['dev'], url: 'http://localhost:8080/' }
  const store = createAppPrefsStore({ filePath, env: {} })
  return { store, filePath, root, settings, project, dir: project.directory }
}

test('独立文件只保留应用覆盖项，规范目录去重，隐藏再恢复不丢失', async t => {
  const { store, dir, root, settings, filePath, project } = await fixture(t)
  await store.patch(dir, { syncModules: false, jvmMemoryOptions: '', debugPort: 5006, customDebugPort: true,
    debugSuspend: true, updateSnapshots: true, password: 'ignored', pid: 123, runtime: {} }, { project, expectedRevision: 0 })
  const prefs = { directory: dir, revision: 1, syncModules: false, jvmMemoryOptions: '', debugPort: 5006, customDebugPort: true }
  assert.deepEqual(JSON.parse(await readFile(filePath)), { version: 1, apps: { [groupKey(dir)]: prefs } })
  assert.deepEqual(await store.get(dir.toUpperCase().replaceAll('\\', '/') + '/'), prefs)
  assert.deepEqual(await store.getScoped([]), {})
  assert.deepEqual(await createAppPrefsStore({ filePath }).getScoped([project]), { [dir]: prefs })
  assert.equal(await readFile(settings, 'utf8'), '{}')
  assert.deepEqual((await readdir(root)).sort(), ['app-prefs.json', 'settings.json'])
  assert.deepEqual(await store.patch(dir, { debugPort: null, customDebugPort: undefined, syncModules: null }),
    { directory: dir, revision: 2, jvmMemoryOptions: '' })
})

test('并发增量写串行合并，旧版本冲突，原子替换失败后仍能继续', async t => {
  const { store, dir, filePath, root } = await fixture(t)
  await Promise.all([store.patch(dir, { jrebel: false }), store.patch(dir, { syncModules: true }), store.patch(dir + '2', { debugEnabled: false })])
  const before = await store.get(dir)
  assert.deepEqual(before, { directory: dir, revision: 2, jrebel: false, syncModules: true })
  const results = await Promise.allSettled([true, false].map(debugEnabled =>
    store.patch(dir, { debugEnabled }, { expectedRevision: 2 })))
  assert.equal(results[0].status, 'fulfilled')
  assert.equal(results[1].reason.status, 409)
  const copy = filePath + '.copy'
  await rename(filePath, copy)
  await mkdir(filePath)
  await assert.rejects(store.patch(dir, { syncModules: false }))
  assert.deepEqual(await store.get(dir), results[0].value)
  assert.deepEqual((await readdir(root)).sort(), ['app-prefs.json', 'app-prefs.json.copy', 'settings.json'])
  await rm(filePath, { recursive: true })
  await rename(copy, filePath)
  await store.patch(dir, { syncModules: false }, { expectedRevision: 3 })
  const reopened = createAppPrefsStore({ filePath })
  assert.equal((await reopened.get(dir)).revision, 4)
  assert.equal((await reopened.get(dir + '2')).debugEnabled, false)
})

test('端口、框架、路径、Profile、JVM 和同步方式校验，访问路径限制同源', async t => {
  const { store, project, dir, root } = await fixture(t)
  for (const patch of [{ debugPort: 0 }, { debugPort: 65536 }, { debugPort: 1.2 }, { debugPort: '5006' },
    { debugEnabled: 1 }, { javaHome: 'abc\n' }, { mavenBin: 'x\ry' }, { syncModules: 'false' },
    { jvmMemoryOptions: '-javaagent:x' }, { moduleSyncMode: 'invalid' }, { startupProfile: 'bad' },
    { frontendPort: 3000 }, { mavenSettings: join(root, 'missing') },
    ...['javascript:alert(1)', '//host', '/\\host', 'https://other/path', 'test\n'].map(customVisitPath => ({ customVisitPath }))]) {
    await assert.rejects(store.patch(dir, patch, { project }), JSON.stringify(patch))
  }
  const frontend = { ...project, framework: 'frontend' }
  for (const patch of [{ frontendPort: -1 }, { jrebel: true }, { debugEnabled: true }]) {
    await assert.rejects(store.patch(dir, patch, { project: frontend }))
  }
  assert.equal((await store.patch(dir, { startupProfile: 'dev', customVisitPath: 'app/home' }, { project })).customVisitPath, '/app/home')
  assert.equal((await store.patch(dir, { customVisitPath: 'http://localhost:8080/a/../b' }, { project })).customVisitPath, '/b')
})

test('批量迁移按字段补缺，保留 false 和空字符串，坏字段与未发现应用不阻断其他记录', async t => {
  const { store, project, dir, filePath } = await fixture(t)
  const web = { directory: dir + '2', framework: 'frontend', port: 3000 }
  await store.patch(dir, { syncModules: false, jvmMemoryOptions: '' })
  const payload = { projectPrefs: {
    [dir]: { syncModules: true, jvmMemoryOptions: '-Xmx1g', jrebel: false, startupProfile: 'bad', moduleSyncMode: '', debugPort: '' },
    [web.directory]: { frontendPort: 3010, customVisitPath: 'home', password: 'ignored' },
    hidden: { startupProfile: 'dev' },
  } }
  const options = { projects: [project, web] }
  const report = await store.importLegacy(payload, options)
  assert.deepEqual(report.imported, [dir, web.directory])
  assert.deepEqual(report.skipped, ['hidden'])
  assert.equal(report.errors.length, 1)
  assert.equal(report.errors[0].field, 'startupProfile')
  assert.deepEqual(await store.get(dir), { directory: dir, revision: 2, syncModules: false, jvmMemoryOptions: '', jrebel: false })
  assert.equal((await store.get(web.directory)).customFrontendPort, true)
  const snapshot = await readFile(filePath, 'utf8')
  assert.deepEqual((await store.importLegacy(payload, options)).imported, [])
  assert.equal(await readFile(filePath, 'utf8'), snapshot)
})
