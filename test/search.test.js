import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { searchProjectFiles } from '../search.js'

test('searchProjectFiles finds case-insensitive content matches with line numbers and skips build dirs', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f10-grep-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))

  await mkdir(join(workspace, 'src', 'main', 'java', 'com', 'demo'), { recursive: true })
  await mkdir(join(workspace, 'src', 'main', 'webapp', 'WEB-INF'), { recursive: true })
  await mkdir(join(workspace, 'target', 'classes'), { recursive: true })
  await mkdir(join(workspace, '.git'), { recursive: true })

  await writeFile(join(workspace, 'src', 'main', 'java', 'com', 'demo', 'LoginAction.java'),
    'package com.demo;\n\npublic class LoginAction {\n    // loginById 免密跳转入口\n    public String loginbyid() {\n        return "success";\n    }\n}\n')
  await writeFile(join(workspace, 'src', 'main', 'webapp', 'WEB-INF', 'web.xml'),
    '<web-app>\n  <servlet>loginbyid</servlet>\n</web-app>\n')
  await writeFile(join(workspace, 'target', 'classes', 'LoginAction.class'), 'loginbyid inside target')
  await writeFile(join(workspace, '.git', 'config'), 'loginbyid inside git')
  await writeFile(join(workspace, 'logo.bin'), 'loginbyid inside binary')

  const result = await searchProjectFiles(workspace, 'LoginById')
  assert.equal(result.query, 'LoginById')
  assert.equal(result.fileCount, 2)
  assert.equal(result.totalMatches, 3)
  assert.equal(result.truncated, false)
  const javaGroup = result.results.find(group => group.name === 'LoginAction.java')
  assert.ok(javaGroup, 'java 源码应出现在结果中')
  assert.deepEqual(javaGroup.hits.map(hit => hit.line), [4, 5])
  const xmlGroup = result.results.find(group => group.name === 'web.xml')
  assert.ok(xmlGroup, 'webapp 配置应出现在结果中')
  assert.equal(xmlGroup.hits[0].line, 2)
  assert.ok(result.results.every(group => !/^(target|\.git)[\\/]/.test(group.relPath)), '构建目录与版本库目录不应被扫描')

  const empty = await searchProjectFiles(workspace, '   ')
  assert.equal(empty.totalMatches, 0)
  assert.deepEqual(empty.results, [])
})

test('searchProjectFiles caps per-file hits, reports truncation and honors total budget', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f10-grep-cap-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))

  const manyLines = Array.from({ length: 60 }, (_, index) => `needle line ${index + 1}`).join('\n')
  await writeFile(join(workspace, 'many.txt'), manyLines)
  await writeFile(join(workspace, 'small.txt'), 'one needle here\n')

  const result = await searchProjectFiles(workspace, 'needle')
  const manyGroup = result.results.find(group => group.name === 'many.txt')
  assert.equal(manyGroup.hits.length, 20)
  assert.equal(manyGroup.truncated, true)
  // 单文件截断不影响其他文件的搜索结果
  const smallGroup = result.results.find(group => group.name === 'small.txt')
  assert.ok(smallGroup, '其他文件的匹配不应被单文件截断影响')
  assert.equal(smallGroup.hits[0].line, 1)
  assert.equal(result.truncated, false)
  assert.equal(result.totalMatches, 21)
})

test('searchProjectFiles skips long binary-like files above the size cap', async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'dsh-f10-grep-big-'))
  t.after(() => rm(workspace, { recursive: true, force: true }))
  const bigText = `needle ${'x'.repeat(600 * 1024)}`
  await writeFile(join(workspace, 'huge.log.txt'), bigText)
  await writeFile(join(workspace, 'tiny.txt'), 'needle here')

  const result = await searchProjectFiles(workspace, 'needle')
  assert.equal(result.fileCount, 1)
  assert.equal(result.results[0].name, 'tiny.txt')
})
