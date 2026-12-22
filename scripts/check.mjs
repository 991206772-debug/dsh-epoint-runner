import { execFileSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import { posix } from 'node:path'

const root = new URL('../', import.meta.url)
const { files } = JSON.parse(await readFile(new URL('package.json', root)))
const runtime = files.filter(file => file.endsWith('.js'))
const scripts = (await readdir(new URL('scripts/', root))).filter(name => name.endsWith('.mjs'))
const node = (...args) => execFileSync(process.execPath, args, { cwd: root, stdio: 'inherit' })

for (const file of new Set([...runtime, 'client.js', ...scripts.map(name => 'scripts/' + name)])) {
  node('--check', file)
}
node('scripts/build-client.mjs', '--check')

// 覆盖 import ... from、直接导入、再导出和字符串字面量的动态导入。
const localImport = /\b(?:from\s*|import\s*(?:\(\s*)?)(['"`])(\.{1,2}\/[^'"`\r\n]+\.js)\1/g
const graph = new Map()
for (const file of runtime) {
  if (file === 'client.js') continue
  const imports = new Set()
  graph.set(file, imports)
  const source = await readFile(new URL(file, root), 'utf8')
  for (const [, , specifier] of source.matchAll(localImport)) {
    const target = posix.join(posix.dirname(file), specifier)
    if (!files.includes(target)) throw new Error(file + ' 引用了未列入 package.json files 的 ' + target)
    if (target !== 'client.js') imports.add(target)
  }
}

const visited = new Set()
const stack = []
function visit(file) {
  if (visited.has(file)) return
  const start = stack.indexOf(file)
  if (start !== -1) throw new Error('运行模块循环依赖：' + [...stack.slice(start), file].join(' -> '))
  stack.push(file)
  for (const target of graph.get(file)) visit(target)
  stack.pop()
  visited.add(file)
}
for (const file of graph.keys()) visit(file)
