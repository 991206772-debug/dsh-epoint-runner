import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { apply } from '../index.js'
import manifest from '../package.json' with { type: 'json' }
import { createUpdateChecker } from '../update.js'

const HOUR_MS = 60 * 60 * 1000
const repo = '991206772-debug/dsh-epoint-runner'
const apiPath = '/api/f10-runner/update'
const latestApi = 'https://api.github.com/repos/' + repo + '/releases/latest'
const releaseUrl = version => 'https://github.com/' + repo + '/releases/tag/v' + version
const releaseResponse = (tag, extra) => Response.json({ tag_name: tag, draft: false, prerelease: false, ...extra })

test('update check shares in-flight work and caches a numerically newer release for six hours', async () => {
  let now = 1000
  let calls = 0
  let respond
  const checker = createUpdateChecker({
    installedVersion: '0.1.9',
    now: () => now,
    fetchFn(url, { signal }) {
      assert.equal(url, latestApi)
      assert.ok(signal instanceof AbortSignal)
      calls++
      if (calls === 1) return new Promise(resolve => { respond = resolve })
      return releaseResponse('v0.1.11')
    },
  })
  const first = checker()
  assert.equal(checker(), first)
  respond(releaseResponse('v0.1.10', { html_url: 'https://other.example/releases' }))
  assert.deepEqual(await first, {
    currentVersion: '0.1.9', latestVersion: '0.1.10', releaseUrl: releaseUrl('0.1.10'),
  })
  now += 6 * HOUR_MS - 1
  assert.equal((await checker()).latestVersion, '0.1.10')
  assert.equal(calls, 1)
  now++
  assert.equal((await checker()).latestVersion, '0.1.11')
  assert.equal(calls, 2)
})

test('update check suppresses older, current, unpublished, and invalid release tags', async () => {
  const fixtures = [
    ['v0.1.1', {}],
    ['v0.1.2', {}],
    ['v0.1.2+repack', {}],
    ['v0.1.3-rc.1', {}],
    ['v0.1.3', { prerelease: true }],
    ['v0.1.3', { draft: true }],
    ['build/0.2.0', {}],
  ]
  for (const [tag, flags] of fixtures) {
    const checker = createUpdateChecker({ installedVersion: '0.1.2', fetchFn: () => releaseResponse(tag, flags) })
    assert.equal(await checker(), null, tag)
  }
  const prerelease = createUpdateChecker({ installedVersion: '0.1.3-rc.1', fetchFn: () => releaseResponse('v0.1.3') })
  assert.equal((await prerelease()).latestVersion, '0.1.3')
  const missing = createUpdateChecker({ fetchFn: () => new Response(null, { status: 404 }) })
  assert.equal(await missing(), null)
})

test('update check recovers after a GitHub failure with a shorter retry interval', async () => {
  let now = 0
  let attempts = 0
  const checker = createUpdateChecker({
    installedVersion: '0.1.2',
    now: () => now,
    fetchFn() {
      attempts++
      if (attempts === 1) throw new Error('Network unavailable')
      return releaseResponse('v0.1.3')
    },
  })
  assert.equal(await checker(), null)
  now = HOUR_MS / 4 - 1
  assert.equal(await checker(), null)
  assert.equal(attempts, 1)
  now++
  assert.equal((await checker()).latestVersion, '0.1.3')
})

test('update endpoint returns the newer release without resolving a session or project', async () => {
  const routes = new Map()
  const target = String(Number(manifest.version.split('.')[0]) + 1) + '.0.0'
  apply({
    effect: callback => callback(),
    connection: { fetch: { register: route => routes.set(route.path, route) } },
    sessions: { get() { assert.fail('An update check must not require a session') } },
    workspaceRegistry: { list() { assert.fail('An update check must not read projects') } },
  }, { fetchRelease: () => releaseResponse('v' + target) })
  const route = routes.get(apiPath)
  assert.deepEqual(route.methods, ['GET'])
  const response = await route.fetch(new Request('http://localhost' + apiPath))
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), {
    update: { currentVersion: manifest.version, latestVersion: target, releaseUrl: releaseUrl(target) },
  })
})

test('sidebar and panel share an update notice and snooze only the displayed version', async () => {
  const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  const views = new Map()
  const prefs = new Map()
  const dispose = []
  const requests = []
  let poll
  let now = 1000
  let offered = '0.1.3'
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props || {}, children }),
    useEffect() {},
    useMemo: compute => compute(),
    useRef: current => ({ current }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useSyncExternalStore: (_subscribe, snapshot) => snapshot(),
  }
  runInNewContext(source, {
    AbortController,
    Date: class extends Date { static now() { return now } },
    fetch: async (path, options) => {
      assert.equal(path, apiPath)
      requests.push(options.signal)
      return Response.json({
        update: { currentVersion: '0.1.2', latestVersion: offered, releaseUrl: releaseUrl(offered) },
      })
    },
    localStorage: { getItem: key => prefs.get(key), setItem: (key, value) => prefs.set(key, value) },
    setInterval: callback => { poll = callback; return 1 },
    clearInterval: () => { poll = null },
    document: { createElement: () => ({ remove() {} }), head: { appendChild() {} } },
    window: {
      __ModuleLoader__: {
        load: ({ factory }) => factory(() => react).apply({
          effect: callback => dispose.push(callback()),
          slots: {
            inject: (_name, register) => register(),
            register: ({ name }, render) => views.set(name, render),
          },
        }),
      },
    },
  })
  const flush = () => new Promise(resolve => setImmediate(resolve))
  const render = node => node.type(node.props)
  const badge = () => render(views.get('sidebar.panellist')())
  const notice = () => {
    const panel = render(views.get('main')())
    return render(panel.children.find(child => child?.type?.name === 'UpdateNotice'))
  }

  try {
    assert.equal(badge().children[1], null)
    await flush()
    assert.equal(badge().children[1].props.className, 'f10-sidebar-update-dot')
    const banner = notice()
    const [link, dismiss] = banner.children[1].children
    assert.equal(link.props.href, releaseUrl('0.1.3'))
    assert.equal(requests.length, 1)
    dismiss.props.onClick()
    assert.equal(badge().children[1], null)
    assert.equal(notice(), null)
    const saved = JSON.parse(prefs.get('f10_runner_prefs_v1'))
    assert.deepEqual(saved.updateSnooze, { version: '0.1.3', until: now + 24 * HOUR_MS })

    now += 24 * HOUR_MS
    poll()
    await flush()
    assert.ok(notice())
    notice().children[1].children[1].props.onClick()
    offered = '0.1.4'
    poll()
    await flush()
    assert.equal(notice().children[1].children[0].props.href, releaseUrl('0.1.4'))
  } finally {
    dispose.forEach(cleanup => cleanup())
  }
  assert.equal(poll, null)
  assert.ok(requests.every(signal => signal.aborted))
})
