import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { createRenderer } from './client.test.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const pkg = JSON.parse(await readFile(join(root, 'package.json')))
const build = (cwd, ...args) => spawnSync(process.execPath, ['scripts/build-client.mjs', ...args], { cwd, encoding: 'utf8' })

test('the dependency-free DSH package includes all local runtime imports and no build inputs', async () => {
  assert.equal(pkg.name, '@local/dsh-f10-runner')
  assert.equal(pkg.dependencies, undefined)
  assert.deepEqual(pkg.exports, { '.': './index.js', './client': './client.js', './package.json': './package.json' })
  assert.deepEqual(pkg.dsh, {
    manifestVersion: 1,
    bundle: { patch: './cordis.patch.yml' },
    client: { platform: 'web', immediately: true, inject: ['@deepseek-ai/dsh-client-ui-slots'] },
  })
  assert.equal((await readFile(join(root, pkg.dsh.bundle.patch), 'utf8')).replaceAll('\r\n', '\n').trim(),
    "- insert:\n    - id: f10-runner\n      name: '@local/dsh-f10-runner'")
  for (const file of ['index.js', 'client.js', 'cordis.patch.yml']) assert.ok(pkg.files.includes(file))
  for (const file of pkg.files) assert.doesNotMatch(file, /^(?:\.\/)?(?:client-src|scripts|test)(?:\/|$)/)
  assert.equal(pkg.scripts.prepack, 'node scripts/build-client.mjs --check')
  const check = spawnSync(process.execPath, ['scripts/check.mjs'], { cwd: root, encoding: 'utf8' })
  assert.equal(check.status, 0, check.stderr)
})

test('client assembly is byte stable across line endings and --check never rewrites a stale bundle', async t => {
  const result = build(root, '--check')
  assert.equal(result.status, 0, result.stderr)
  const dir = await mkdtemp(join(tmpdir(), 'client build '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ['scripts', 'client-src', 'log-filter.js']) await cp(join(root, name), join(dir, name), { recursive: true })
  const output = join(dir, 'client.js')
  const expected = (await readFile(join(root, 'client.js'), 'utf8')).replaceAll('\r\n', '\n')
  for (const eol of ['\n', '\r\n']) {
    for (const name of await readdir(join(dir, 'client-src'))) {
      const file = join(dir, 'client-src', name)
      await writeFile(file, (await readFile(file, 'utf8')).replace(/\r?\n/g, eol))
    }
    const run = build(dir)
    assert.equal(run.status, 0, run.stderr)
    assert.ok((await readFile(output)).equals(Buffer.from(expected)))
  }
  const crlf = expected.replaceAll('\n', '\r\n')
  await writeFile(output, crlf)
  assert.equal(build(dir, '--check').status, 0)
  assert.ok((await readFile(output, 'utf8')) === crlf)
  await writeFile(output, 'stale')
  const stale = build(dir, '--check')
  assert.notEqual(stale.status, 0)
  assert.match(stale.stderr, /npm run build:client/)
  assert.equal(await readFile(output, 'utf8'), 'stale')
})

test('check rejects omitted static and dynamic runtime imports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'client imports '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ['scripts', 'client-src', 'client.js', 'log-filter.js']) await cp(join(root, name), join(dir, name), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', files: ['server.js', 'client.js'] }))
  for (const code of ["import { a } from './missing.js'", "import('./missing.js')"]) {
    await writeFile(join(dir, 'server.js'), code)
    const check = spawnSync(process.execPath, ['scripts/check.mjs'], { cwd: dir, encoding: 'utf8' })
    assert.notEqual(check.status, 0)
    assert.match(check.stderr, /server\.js .*package\.json files .*missing\.js/)
  }
})

test('check reports the complete cycle for static, re-exported and dynamic runtime imports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'runner cycle '))
  t.after(() => rm(dir, { recursive: true, force: true }))
  for (const name of ['scripts', 'client-src', 'client.js', 'log-filter.js']) await cp(join(root, name), join(dir, name), { recursive: true })
  await writeFile(join(dir, 'package.json'), JSON.stringify({ type: 'module', files: ['a.js', 'b.js', 'client.js'] }))
  await writeFile(join(dir, 'a.js'), "import './b.js'")
  for (const source of ["import './a.js'", "export * from './a.js'", "await import('./a.js')"]) {
    await writeFile(join(dir, 'b.js'), source)
    const check = spawnSync(process.execPath, ['scripts/check.mjs'], { cwd: dir, encoding: 'utf8' })
    assert.notEqual(check.status, 0, source)
    assert.match(check.stderr, /a\.js -> b\.js -> a\.js/)
  }
})

test('settings validates memory without loading the process runner', async () => {
  assert.doesNotMatch(await readFile(join(root, 'settings.js'), 'utf8'), /import\s*\(\s*['"]\.\/runner\.js['"]/)
})

test('existing import paths expose the extracted Maven and probe helpers unchanged', async () => {
  const model = await import('../maven-model.js')
  const project = await import('../project.js')
  for (const key of ['PROFILE_NAME', 'stripXmlComments', 'resolvePomPlaceholders', 'parsePomMetadata', 'withF9MavenProfile']) {
    assert.ok(model[key])
    assert.equal(project[key], model[key])
  }
  const env = await import('../maven-env.js')
  const runner = await import('../runner.js')
  const settings = await import('../settings.js')
  assert.equal(runner.validateJvmMemoryOptions, env.validateJvmMemoryOptions)
  assert.equal(runner.buildMavenEnv, env.buildMavenEnv)
  assert.equal(runner.DEFAULT_DEBUG_PORT, settings.DEFAULT_DEBUG_PORT)
  assert.equal((await import('../f9-startup.js')).normalizeProbe, settings.normalizeProbe)
})

test('DSH registers once, mounts the stylesheet and recovers both panel slots after invalid children', async () => {
  const render = createRenderer()
  const { react } = render
  const h = react.createElement
  let fail = false
  react.createElement = (type, props, ...children) => {
    if (fail && type?.name === 'UpdateNotice') return h('span', null, { invalid: true })
    return h(type, props, ...children)
  }
  const registrations = []
  const required = []
  const styles = []
  const errors = []
  const slots = new Map()
  const cleanup = []
  const requests = []
  const source = await readFile(join(root, 'client.js'), 'utf8')
  runInNewContext(source, {
    window: { __ModuleLoader__: { load: module => registrations.push(module) } },
    console: { error: (...args) => errors.push(args) },
    document: {
      createElement: tag => ({ tag, remove() { styles.splice(styles.indexOf(this), 1) } }),
      head: { appendChild: node => styles.push(node) },
    },
    AbortController, URLSearchParams,
    fetch: async (url, { signal }) => {
      requests.push({ url, signal })
      return Response.json({})
    },
    setTimeout() {}, clearTimeout() {}, setInterval() {}, clearInterval() {},
  })
  assert.deepEqual(registrations.map(item => item.id), [pkg.name])
  const plugin = registrations[0].factory(name => { required.push(name); return react })
  assert.deepEqual(required, ['react'])
  plugin.apply({
    effect: setup => cleanup.push(setup()),
    slots: {
      inject: (_scope, register) => register(),
      register: ({ name }, view) => slots.set(name, view),
    },
  })
  assert.deepEqual(styles.map(node => node.tag), ['style'])
  const css = (await readFile(join(root, 'client-src/panel.css'), 'utf8')).replaceAll('\r\n', '\n')
  assert.ok(styles[0].textContent === css)
  assert.match(css, /\.f10-panel\s*\{[^}]*color-scheme: light;/)
  assert.match(css, /\.f10-panel\[data-theme=dark\]\s*\{[^}]*color-scheme: dark;/)
  for (const name of ['main', 'conversation.view']) {
    const view = () => slots.get(name)({ scope: { sessionId: 'demo' } })
    fail = true
    const fallback = render(view())
    assert.equal(fallback.props.role, 'alert')
    assert.match(fallback.children[1].children[0], /Objects are not valid as a React child.*invalid/)
    const button = fallback.children.find(node => node.type === 'button')
    assert.equal(button.children[0], '重新加载面板')
    fail = false
    assert.equal(render(view()).props.role, 'alert')
    button.props.onClick()
    assert.equal(render(view()).props['aria-label'], 'Epoint 运行面板')
    const request = requests.findLast(item => item.url.includes('/state?'))
    assert.equal(new URLSearchParams(request.url.split('?')[1]).get('session'), name === 'main' ? '' : 'demo')
    render.unmount()
    assert.equal(request.signal.aborted, true)
  }
  assert.equal(errors.length, 2)
  assert.ok(errors.every(([, error, stack]) => error.message.includes('invalid') && stack.includes('PanelErrorBoundary')))
  for (const dispose of cleanup) dispose()
  assert.equal(styles.length, 0)
  assert.equal(requests[0].signal.aborted, true)
})

test('nested keyed hooks survive reorder and release effects and store subscriptions on replacement or unmount', () => {
  const render = createRenderer()
  const { createElement: h, useState, useRef, useEffect, useMemo, useCallback, useSyncExternalStore } = render.react
  const listeners = new Set()
  const cleanups = []
  let snapshot = 0
  function subscribe(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function Row({ id }) {
    const [n, set] = useState(0)
    const ref = useRef(id)
    const memo = useMemo(() => ({ id, n }), [n])
    const increment = useCallback(() => set(v => v + 1), [])
    useEffect(() => () => cleanups.push(id + n), [n])
    const value = useSyncExternalStore(subscribe, () => id === 'a' ? snapshot : 0)
    return h('button', { ref, memo, increment }, id, n, value)
  }
  function List({ ids }) {
    return h('div', null, ...ids.map(id => h(Row, { key: id, id })))
  }
  const list = (...ids) => render(h(List, { ids })).children
  const [a, b] = list('a', 'b')
  assert.equal(listeners.size, 2)
  a.props.increment()
  const [b2, a2] = list('b', 'a')
  assert.deepEqual(a2.children, ['a', 1, 0])
  assert.deepEqual(b2.children, ['b', 0, 0])
  assert.equal(a2.props.ref, a.props.ref)
  assert.equal(a2.props.increment, a.props.increment)
  assert.equal(b2.props.memo, b.props.memo)
  assert.notEqual(a2.props.memo, a.props.memo)
  assert.deepEqual(cleanups, ['a0'])
  for (const listener of listeners) listener()
  assert.equal(render.count(Row), 4)
  snapshot++
  for (const listener of listeners) listener()
  assert.equal(render.count(List), 2)
  assert.equal(render.count(Row), 5)
  assert.deepEqual(render.current.children[1].children, ['a', 1, 1])
  const [, c] = list('b', 'c')
  assert.deepEqual(c.children, ['c', 0, 0])
  assert.notEqual(c.props.ref, a.props.ref)
  assert.deepEqual(cleanups, ['a0', 'a1'])
  assert.equal(listeners.size, 2)
  render.unmount()
  assert.equal(listeners.size, 0)
  assert.deepEqual(cleanups, ['a0', 'a1', 'b0', 'c0'])
})
