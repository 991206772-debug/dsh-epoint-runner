import manifest from './package.json' with { type: 'json' }

const repository = manifest.repository.url.replace(/\.git$/, '')
const latestReleaseApi = `https://api.github.com/repos${new URL(repository).pathname}/releases/latest`
const CACHE_MS = 6 * 60 * 60 * 1000
const RETRY_MS = 15 * 60 * 1000
const VERSION_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/

function parseVersion(value) {
  const match = typeof value === 'string' ? value.match(VERSION_RE) : null
  return match && { core: match.slice(1, 4), prerelease: Boolean(match[4]) }
}

function isNewerStable(latest, current) {
  if (!latest || latest.prerelease || !current) return false
  for (let part = 0; part < current.core.length; part++) {
    const nextNumber = BigInt(latest.core[part])
    const currentNumber = BigInt(current.core[part])
    if (nextNumber !== currentNumber) return nextNumber > currentNumber
  }
  return current.prerelease
}

export function createUpdateChecker({ installedVersion = manifest.version, fetchFn = fetch, now = Date.now } = {}) {
  const current = parseVersion(installedVersion)
  let nextCheckAt = 0
  let cached = null
  let pending = null

  async function refresh() {
    let ttl = CACHE_MS
    cached = null
    try {
      const response = await fetchFn(latestReleaseApi, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'dsh-epoint-runner' },
        signal: AbortSignal.timeout(5000),
      })
      if (response.status === 404) return null
      if (!response.ok) throw new Error('Release lookup failed')
      const release = await response.json()
      const latest = parseVersion(release?.tag_name)
      if (release?.draft || release?.prerelease || !isNewerStable(latest, current)) return null
      cached = {
        currentVersion: installedVersion,
        latestVersion: latest.core.join('.'),
        releaseUrl: `${repository}/releases/tag/${encodeURIComponent(release.tag_name)}`,
      }
      return cached
    } catch {
      ttl = RETRY_MS
      return null
    } finally {
      nextCheckAt = now() + ttl
    }
  }

  return function getUpdate() {
    if (pending) return pending
    if (now() < nextCheckAt) return Promise.resolve(cached)
    pending = refresh().finally(() => { pending = null })
    return pending
  }
}
