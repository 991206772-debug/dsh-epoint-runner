import { access, readdir, readFile, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep, win32 } from 'node:path'
import { parseProperties, readViteBackendUrl, summarizeJdbcUrl } from './config.js'
import { readDeclaredTomcat, readLocalRepository } from './maven-xml.js'
import { attachF9StartupHints } from './f9-routing.js'
import {
  collectProjectToolHints,
  detectJrebelAgent,
  extractJavaHomeFromLauncher,
  findJdkByMajor,
  inspectEffectiveEnvironment,
  inspectJavaHome,
  pathExists as fileOrDirExists,
} from './settings.js'

export const PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

const MAX_SCAN_DEPTH = 4
const MAX_VISITED_DIRS = 2048
const SCAN_CONCURRENCY = 16
const SKIP_SCAN_DIRS = new Set([
  'build', 'target', 'node_modules', 'logs', 'dist',
  'src', 'WEB-INF', 'META-INF', 'images', 'images_v2', 'docs', 'doc', 'artwork', 'data',
  '.turbo', '.next', '.nuxt', '.cache', 'coverage', 'vendor', 'bin', 'classes', '__pycache__',
  'test-results', 'playwright-report', 'tmp', 'temp', 'tests', 'test', 'e2e', '__tests__',
  'public', 'assets', 'static', 'scripts', 'gradle', 'webapp', 'resources',
])

function textFile(path) {
  return readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return ''
    throw error
  })
}

async function pathExists(targetPath) {
  try {
    await access(targetPath)
    return true
  } catch {
    return false
  }
}

export function stripXmlComments(text) {
  return String(text || '').replace(/<!--[\s\S]*?-->/g, '')
}

function xmlTagValue(block, tagName) {
  const match = String(block || '').match(new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`))
  return match ? match[1].trim() : ''
}

export function resolvePomPlaceholders(value, { artifactId = '', properties = {} } = {}) {
  let result = typeof value === 'string' ? value.trim() : ''
  if (!result) return ''
  for (let round = 0; round < 3; round++) {
    const next = result.replace(/\$\{([^}]+)\}/g, (raw, key) => {
      if (key === 'project.artifactId' || key === 'artifactId') return artifactId || raw
      if (Object.prototype.hasOwnProperty.call(properties, key)) return properties[key]
      return raw
    })
    if (next === result) break
    result = next
  }
  return result
}

function readPomProperties(scope) {
  const block = scope.match(/<properties>([\s\S]*?)<\/properties>/)?.[1] || ''
  return Object.fromEntries(Array.from(block.matchAll(/<([a-zA-Z0-9_.-]+)>([^<]*)<\/\1>/g), match => [match[1], match[2].trim()]))
}

function readPomDependencies(scope) {
  const direct = scope
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<reporting>[\s\S]*?<\/reporting>/g, '')
  const block = direct.match(/<dependencies>([\s\S]*?)<\/dependencies>/)?.[1] || ''
  return Array.from(block.matchAll(/<dependency>([\s\S]*?)<\/dependency>/g), match => {
    const dependency = match[1].replace(/<exclusions>[\s\S]*?<\/exclusions>/g, '')
    return {
      groupId: xmlTagValue(dependency, 'groupId'),
      artifactId: xmlTagValue(dependency, 'artifactId'),
      scope: (xmlTagValue(dependency, 'scope') || 'compile').toLowerCase(),
    }
  }).filter(dependency => dependency.groupId && dependency.artifactId)
}

function pomCoordinateContext(pom, properties) {
  return {
    artifactId: pom.artifactId,
    properties: {
      ...properties,
      'project.groupId': pom.groupId,
      'pom.groupId': pom.groupId,
      'pom.artifactId': pom.artifactId,
      'project.parent.groupId': pom.parentGroupId,
      'parent.groupId': pom.parentGroupId,
      'project.parent.artifactId': pom.parentArtifactId,
      'parent.artifactId': pom.parentArtifactId,
    },
  }
}

function resolvePomDependencies(dependencies, context) {
  return dependencies.map(dependency => ({
    ...dependency,
    groupId: resolvePomPlaceholders(dependency.groupId, context),
    artifactId: resolvePomPlaceholders(dependency.artifactId, context),
  }))
}

function dependencyCoordinates(pom, inheritedProperties, profile = '') {
  const active = pom.profiles.filter(item => profile ? item.id === profile : item.activeByDefault)
  const properties = Object.assign({}, inheritedProperties, pom.properties, ...active.map(item => item.properties))
  const dependencies = [...pom.dependencies, ...active.flatMap(item => item.dependencies)]
  const coordinates = resolvePomDependencies(dependencies, pomCoordinateContext(pom, properties))
    .filter(item => item.scope !== 'test' && item.groupId && item.artifactId && !(item.groupId + item.artifactId).includes('${'))
    .map(item => `${item.groupId}:${item.artifactId}`)
  return [...new Set(coordinates)]
}

export function parsePomMetadata(pomText, { rawCoordinates = false } = {}) {
  const clean = stripXmlComments(pomText)
  if (!clean.trim()) return null

  const parentMatch = clean.match(/<parent>([\s\S]*?)<\/parent>/)
  const parentBlock = parentMatch ? parentMatch[1] : ''
  const parentGroupId = xmlTagValue(parentBlock, 'groupId')
  const parentArtifactId = xmlTagValue(parentBlock, 'artifactId')
  const parentVersion = xmlTagValue(parentBlock, 'version')
  const parentRelative = /<relativePath\s*(?:\/>|>([\s\S]*?)<\/relativePath>)/.exec(parentBlock)

  const topLevelOnly = clean
    .replace(/<parent>[\s\S]*?<\/parent>/g, '')
    .replace(/<dependencyManagement>[\s\S]*?<\/dependencyManagement>/g, '')
    .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '')
    .replace(/<reporting>[\s\S]*?<\/reporting>/g, '')
    .replace(/<properties>[\s\S]*?<\/properties>/g, '')
    .replace(/<modules>[\s\S]*?<\/modules>/g, '')

  const groupId = xmlTagValue(topLevelOnly, 'groupId') || parentGroupId
  const artifactId = xmlTagValue(topLevelOnly, 'artifactId')
  const version = xmlTagValue(topLevelOnly, 'version') || parentVersion
  const packaging = (xmlTagValue(topLevelOnly, 'packaging') || 'jar').toLowerCase()

  const topPropsScope = clean
    .replace(/<profiles>[\s\S]*?<\/profiles>/g, '')
    .replace(/<build>[\s\S]*?<\/build>/g, '')
    .replace(/<reporting>[\s\S]*?<\/reporting>/g, '')
  const properties = readPomProperties(topPropsScope)

  const modules = []
  const modulesMatch = topPropsScope.match(/<modules>([\s\S]*?)<\/modules>/)
  if (modulesMatch) {
    const modPattern = /<module>([\s\S]*?)<\/module>/g
    let modMatch
    while ((modMatch = modPattern.exec(modulesMatch[1])) !== null) {
      const mod = modMatch[1].trim()
      if (mod) modules.push(mod)
    }
  }

  const coordinates = { groupId, artifactId, parentGroupId, parentArtifactId }
  const resolveDependencies = (deps, props) => rawCoordinates
    ? deps : resolvePomDependencies(deps, pomCoordinateContext(coordinates, props))
  const dependencies = resolveDependencies(readPomDependencies(topPropsScope), properties)

  const profiles = []
  const profilesMatch = clean.match(/<profiles>([\s\S]*?)<\/profiles>/)
  if (profilesMatch) {
    const profilePattern = /<profile>([\s\S]*?)<\/profile>/g
    let pMatch
    while ((pMatch = profilePattern.exec(profilesMatch[1])) !== null) {
      const block = pMatch[1]
      const blockWithoutNested = block
        .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
        .replace(/<activation>[\s\S]*?<\/activation>/g, '')
        .replace(/<properties>[\s\S]*?<\/properties>/g, '')
      const id = xmlTagValue(blockWithoutNested, 'id')
      if (!id || !PROFILE_NAME.test(id)) continue
      const activeByDefault = /<activeByDefault>\s*true\s*<\/activeByDefault>/i.test(block)
      const bootClass = xmlTagValue(block, 'bootClass')
      const profileProperties = readPomProperties(block.replace(/<build>[\s\S]*?<\/build>/g, ''))
      const profileDependencies = readPomDependencies(block).filter(dep => dep.scope !== 'test')
      profiles.push({
        id, activeByDefault, bootClass, properties: profileProperties,
        dependencies: resolveDependencies(profileDependencies, { ...properties, ...profileProperties }),
      })
    }
  }

  let hasTomcat7Plugin = false
  let tomcatPluginPort = ''
  let tomcatPluginPath = ''
  const projectBuild = clean.replace(/<profiles>[\s\S]*?<\/profiles>/g, '').match(/<build>([\s\S]*?)<\/build>/)?.[1] || ''
  const buildPaths = projectBuild.replace(
    /<(pluginManagement|plugins|resources|testResources|extensions)>[\s\S]*?<\/\1>/g, '',
  )
  const buildMatch = clean.match(/<build>([\s\S]*?)<\/build>/)
  if (buildMatch) {
    const pluginPattern = /<plugin>([\s\S]*?)<\/plugin>/g
    let plMatch
    while ((plMatch = pluginPattern.exec(buildMatch[1])) !== null) {
      const plBlock = plMatch[1]
      if (!/<artifactId>\s*tomcat7-maven-plugin\s*<\/artifactId>/.test(plBlock)) continue
      hasTomcat7Plugin = true
      const cfgMatch = plBlock.match(/<configuration>([\s\S]*?)<\/configuration>/)
      if (cfgMatch) {
        const cfgDirect = cfgMatch[1]
          .replace(/<systemProperties>[\s\S]*?<\/systemProperties>/g, '')
          .replace(/<dependencies>[\s\S]*?<\/dependencies>/g, '')
        tomcatPluginPort = xmlTagValue(cfgDirect, 'port')
        tomcatPluginPath = xmlTagValue(cfgDirect, 'path')
      }
      break
    }
  }

  let declaredTomcat = null
  if (clean.includes('tomcat7-maven-plugin')) {
    try {
      declaredTomcat = readDeclaredTomcat(clean)
    } catch {
      // Keep metadata discovery tolerant of POMs Maven has not validated yet.
    }
  }

  return {
    groupId,
    artifactId,
    version,
    packaging,
    parentGroupId,
    parentArtifactId,
    parentVersion,
    parentRelativePath: parentRelative ? (parentRelative[1] || '').trim() : '../pom.xml',
    properties,
    modules,
    dependencies,
    profiles,
    hasTomcat7Plugin: hasTomcat7Plugin || Boolean(declaredTomcat),
    tomcatPluginPort,
    tomcatPluginPath,
    declaredTomcat,
    buildDirectory: xmlTagValue(buildPaths, 'directory'),
    classesDirectory: xmlTagValue(buildPaths, 'outputDirectory'),
    sourceDirectory: xmlTagValue(buildPaths, 'sourceDirectory'),
  }
}

function mergeTomcat(parent, declared) {
  const inherited = parent?.inheritable ? parent : null
  if (!declared) return inherited
  if (!inherited || declared.replacesConfiguration) return declared
  return { ...declared, port: declared.port || inherited.port, path: declared.path || inherited.path }
}

function inheritedTomcatProperty(value, name) {
  return !value || value === '$' + '{' + name + '}' ? name : ''
}

function createMavenParentResolver() {
  const poms = new Map()
  const settings = new Map()
  const home = homedir()

  function loadParent(path) {
    if (!poms.has(path)) poms.set(path, (async () => {
      let file = path
      const source = await readFile(file, 'utf8').catch(error => {
        if (error.code !== 'EISDIR') throw error
        file = join(path, 'pom.xml')
        return readFile(file, 'utf8')
      })
      return { file, pom: parsePomMetadata(source) }
    })().catch(() => null))
    return poms.get(path)
  }

  function localRepository(path) {
    if (!path) return ''
    if (!settings.has(path)) {
      settings.set(path, readFile(path, 'utf8').then(readLocalRepository).catch(() => ''))
    }
    return settings.get(path)
  }

  async function resolveRepository(directory, toolchain) {
    const argumentsFromEnv = [process.env.JAVA_TOOL_OPTIONS, process.env.MAVEN_OPTS, process.env._JAVA_OPTIONS]
      .flatMap(value => value?.match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || [])
      .map(value => value.replace(/"([^"]*)"|'([^']*)'/g, (_, doubleQuoted, singleQuoted) => doubleQuoted ?? singleQuoted))
    const explicit = argumentsFromEnv.findLast(value => value.startsWith('-Dmaven.repo.local='))
      ?.slice('-Dmaven.repo.local='.length)
    const userSettings = toolchain.mavenSettings || join(home, '.m2', 'settings.xml')
    const globalSettings = isAbsolute(toolchain.mavenBin)
      ? join(dirname(dirname(toolchain.mavenBin)), 'conf', 'settings.xml') : ''
    const configured = explicit || await localRepository(userSettings) || await localRepository(globalSettings)
    if (!configured) return join(home, '.m2', 'repository')
    const interpolated = configured.replace(/\$\{(user\.home|env\.[^}]+)\}/g, (raw, key) =>
      key === 'user.home' ? home : (process.env[key.slice(4)] || raw))
    return /\$\{/.test(interpolated) ? '' : resolve(directory, interpolated)
  }

  return async function resolveParents(directory, childPom, toolchain) {
    const chain = []
    const seen = new Set()
    let directoryOfPom = directory
    let pom = childPom
    let repository
    while (pom.parentGroupId && pom.parentArtifactId && pom.parentVersion) {
      const [groupId, artifactId, version] = [pom.parentGroupId, pom.parentArtifactId, pom.parentVersion]
        .map(value => resolvePomPlaceholders(value, pom))
      const key = [groupId, artifactId, version].join(':')
      if (seen.has(key)) break
      seen.add(key)

      const matches = candidate => candidate?.pom?.packaging === 'pom'
        && candidate.pom.groupId === groupId && candidate.pom.artifactId === artifactId
        && resolvePomPlaceholders(candidate.pom.version, candidate.pom) === version
      let parent = pom.parentRelativePath ? await loadParent(resolve(directoryOfPom, pom.parentRelativePath)) : null
      if (!matches(parent)) {
        // Coordinates name a single Maven cache entry. Do not search repository directories.
        if (!/^[\w-]+(?:\.[\w-]+)*$/.test(groupId) || !/^[\w-][\w.-]*$/.test(artifactId)
          || !/^[\w+-][\w.+-]*$/.test(version)) break
        repository ??= await resolveRepository(directory, toolchain)
        if (!repository) break
        parent = await loadParent(join(repository, ...groupId.split('.'), artifactId, version, artifactId + '-' + version + '.pom'))
      }
      if (!matches(parent)) break
      chain.push(parent.pom)
      directoryOfPom = dirname(parent.file)
      pom = parent.pom
    }

    const model = { properties: {}, tomcat: null }
    for (const parent of chain.reverse()) {
      Object.assign(model.properties, parent.properties)
      model.tomcat = mergeTomcat(model.tomcat, parent.declaredTomcat)
      if (parent.buildDirectory) model.buildDirectory = parent.buildDirectory
      if (parent.sourceDirectory) model.sourceDirectory = parent.sourceDirectory
    }
    return model
  }
}

function resolveMavenBuildPaths(pom, directory) {
  const context = {
    artifactId: pom.artifactId,
    properties: { ...pom.properties, basedir: directory, 'project.basedir': directory },
  }
  const pathFor = value => {
    const path = resolvePomPlaceholders(value, context)
    return path && !path.includes('${') ? resolve(directory, path) : ''
  }
  const buildDirectory = pathFor(pom.buildDirectory || 'target')
  if (buildDirectory) context.properties['project.build.directory'] = buildDirectory
  return {
    version: resolvePomPlaceholders(pom.version, context),
    classesDirectory: pathFor(pom.classesDirectory || '${project.build.directory}/classes'),
    sourceDirectory: pathFor(pom.sourceDirectory || 'src/main/java'),
  }
}

async function readDevflowLocalJson(projectDir, workspaceRoot) {
  const candidates = []
  if (workspaceRoot) candidates.push(join(workspaceRoot, '.devflow', 'local.json'))
  const parentDir = dirname(projectDir)
  if (parentDir && parentDir !== projectDir) candidates.push(join(parentDir, '.devflow', 'local.json'))
  const grandParentDir = dirname(parentDir)
  if (grandParentDir && grandParentDir !== parentDir) candidates.push(join(grandParentDir, '.devflow', 'local.json'))
  candidates.push(join(projectDir, '.devflow', 'local.json'))

  for (const filePath of [...new Set(candidates)]) {
    const raw = await textFile(filePath)
    if (!raw) continue
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') return parsed
    } catch {
      // ignore malformed local.json
    }
  }
  return null
}

export async function detectF10Toolchain(projectDirOrEnv = null, workspaceRoot = '', envContext = null) {
  const hasProjectDir = typeof projectDirOrEnv === 'string' && projectDirOrEnv.length > 0
  const projectDir = hasProjectDir ? projectDirOrEnv : ''
  const rawEnvCtx = hasProjectDir ? envContext : projectDirOrEnv

  const hintDirs = projectDir
    ? [...new Set([projectDir, dirname(projectDir), workspaceRoot].filter(Boolean))]
    : []

  const [localJson, projHints, resolvedEnv] = await Promise.all([
    projectDir ? readDevflowLocalJson(projectDir, workspaceRoot) : Promise.resolve(null),
    projectDir ? collectProjectToolHints(hintDirs) : Promise.resolve({ wrapperLaunchers: [], workspaceLaunchers: [], jdkDirs: [] }),
    rawEnvCtx?.effective ? Promise.resolve(rawEnvCtx) : inspectEffectiveEnvironment(rawEnvCtx || {}),
  ])

  const f10Res = resolvedEnv.resolved?.f10 || {}
  const globalGradle = resolvedEnv.effective?.f10?.gradleLauncher || ''
  const globalGradleSource = f10Res.gradleLauncher?.source || 'none'
  const globalGradleStatus = f10Res.gradleLauncher?.status || 'missing'

  let gradleLauncher = ''
  let gradleSource = 'none'
  let gradleStatus = 'missing'

  const localLauncher = typeof localJson?.gradleLauncher === 'string' ? localJson.gradleLauncher.trim() : ''
  if (localLauncher && await fileOrDirExists(localLauncher)) {
    gradleLauncher = localLauncher
    gradleSource = 'project'
    gradleStatus = 'project'
  } else if (globalGradleSource === 'manual' && globalGradle) {
    gradleLauncher = globalGradle
    gradleSource = 'manual'
    gradleStatus = globalGradleStatus
  } else if (projHints.wrapperLaunchers.length > 0) {
    gradleLauncher = projHints.wrapperLaunchers[0]
    gradleSource = 'wrapper'
    gradleStatus = 'auto'
  } else if (projHints.workspaceLaunchers.length > 0) {
    gradleLauncher = projHints.workspaceLaunchers[0]
    gradleSource = 'workspace'
    gradleStatus = 'auto'
  } else if (globalGradle) {
    gradleLauncher = globalGradle
    gradleSource = globalGradleSource
    gradleStatus = globalGradleStatus
  }

  const globalJava = resolvedEnv.effective?.f10?.javaHome || ''
  const globalJavaVersion = f10Res.javaHome?.version || ''
  const globalJavaSource = f10Res.javaHome?.source || 'none'
  const globalJavaStatus = f10Res.javaHome?.status || 'missing'

  let javaHome = ''
  let javaVersion = ''
  let javaSource = 'none'
  let javaStatus = 'missing'

  const localJava = await inspectJavaHome(localJson?.javaHome, { runVersionProbe: false })
  if (localJava.valid && (localJava.major === null || localJava.major === 21)) {
    javaHome = localJava.path
    javaVersion = localJava.version || ''
    javaSource = 'project'
    javaStatus = 'project'
  } else if (globalJavaSource === 'manual' && globalJava) {
    javaHome = globalJava
    javaVersion = globalJavaVersion
    javaSource = 'manual'
    javaStatus = globalJavaStatus
  } else {
    const launcherCandidate = gradleLauncher && gradleLauncher !== globalGradle
      ? await extractJavaHomeFromLauncher(gradleLauncher)
      : ''
    const projJavaCandidates = [launcherCandidate, ...projHints.jdkDirs].filter(Boolean)
    const projJdk21 = projJavaCandidates.length
      ? await findJdkByMajor(21, projJavaCandidates, process.env, { onlyCandidates: true })
      : null
    if (projJdk21?.valid) {
      javaHome = projJdk21.path
      javaVersion = projJdk21.version || ''
      javaSource = launcherCandidate && projJdk21.path.toLowerCase() === launcherCandidate.toLowerCase() ? 'launcher' : 'workspace'
      javaStatus = 'auto'
    } else if (globalJava) {
      javaHome = globalJava
      javaVersion = globalJavaVersion
      javaSource = globalJavaSource
      javaStatus = globalJavaStatus
    }
  }

  return {
    gradleLauncher,
    gradleStatus,
    gradleSource,
    javaHome,
    javaVersion,
    javaStatus,
    javaSource,
  }
}

export async function detectF9Toolchain(projectDir, workspaceRoot = '', envContext = null) {
  const [localJson, resolvedEnv] = await Promise.all([
    readDevflowLocalJson(projectDir, workspaceRoot),
    envContext?.effective ? Promise.resolve(envContext) : inspectEffectiveEnvironment(envContext || {}),
  ])
  const f9Cfg = resolvedEnv.settings?.f9 || {}
  const f9Eff = resolvedEnv.effective?.f9 || {}

  const localJava = await inspectJavaHome(localJson?.javaHome, { runVersionProbe: false })
  const javaHome = localJava.valid && (localJava.major === null || localJava.major === 8) ? localJava.path : f9Eff.javaHome || ''
  const mavenBin = await fileOrDirExists(localJson?.mavenBin) ? localJson.mavenBin : f9Eff.mavenBin || ''

  let mavenSettings = ''
  for (const candidate of [localJson?.mavenSettings, f9Cfg.mavenSettings, process.env.F9_MAVEN_SETTINGS].filter(Boolean)) {
    if (await fileOrDirExists(candidate)) {
      mavenSettings = candidate
      break
    }
  }
  let detectedSettings = mavenSettings
  if (!detectedSettings && mavenBin) {
    const maybeConf = win32.join(win32.dirname(win32.dirname(mavenBin)), 'conf', 'settings.xml')
    if (await fileOrDirExists(maybeConf)) detectedSettings = maybeConf
  }
  if (!detectedSettings) detectedSettings = resolvedEnv.detected?.f9?.mavenSettings || ''

  const sameTools = javaHome === f9Eff.javaHome && mavenBin === f9Eff.mavenBin
  const jrebelJar = (f9Cfg.jrebelJar || sameTools
    ? f9Eff.jrebelJar
    : await detectJrebelAgent({ javaHome, mavenBin })) || null

  return {
    javaHome,
    mavenBin,
    mavenSettings,
    detectedSettings,
    jrebelJar,
  }
}

function stripKotlinComments(text) {
  const withoutBlock = String(text || '').replace(/\/\*[\s\S]*?\*\//g, '')
  return withoutBlock.split(/\r?\n/).map(line => {
    let inString = false
    let escaped = false
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]
      if (escaped) { escaped = false; continue }
      if (ch === '\\' && inString) { escaped = true; continue }
      if (ch === '"') { inString = !inString; continue }
      if (!inString && ch === '/' && line[i + 1] === '/') return line.slice(0, i)
    }
    return line
  }).join('\n')
}

function parseIncludedBuildPaths(settingsText) {
  const cleaned = stripKotlinComments(settingsText)
  const paths = []
  const pattern = /\bincludeBuildIfExists\s*\(\s*"([^"]+)"/g
  let match
  while ((match = pattern.exec(cleaned)) !== null) {
    if (match[1].trim()) paths.push(match[1].trim())
  }
  return paths
}

async function collectModuleClassDirs(buildDir) {
  const dirs = []
  const hasRootBuild = (await pathExists(join(buildDir, 'build.gradle.kts')))
    || (await pathExists(join(buildDir, 'build.gradle')))
    || (await pathExists(join(buildDir, 'src', 'main', 'java')))
  if (hasRootBuild) dirs.push(join(buildDir, 'build', 'classes', 'java', 'main'))

  const skip = new Set(['build', 'target', 'node_modules', 'gradle', 'dist', 'logs'])
  const entries = await readdir(buildDir, { withFileTypes: true }).catch(() => [])
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || skip.has(entry.name)) continue
    const subDir = join(buildDir, entry.name)
    if ((await pathExists(join(subDir, 'build.gradle.kts'))) || (await pathExists(join(subDir, 'build.gradle')))) {
      dirs.push(join(subDir, 'build', 'classes', 'java', 'main'))
    }
  }
  if (!dirs.length) dirs.push(join(buildDir, 'build', 'classes', 'java', 'main'))
  return [...new Set(dirs)]
}

async function inspectHotload(directory, settingsText, gradlePropsText, framePropsText) {
  const frameProps = parseProperties(framePropsText)
  const gradleProps = parseProperties(gradlePropsText)
  const classfileEnabled = frameProps['hotload.dev.classfile.enabled'] === '1'
  const jarWatchEnabled = frameProps['jarhotload.watch.enabled'] === '1'
  const jarWatchPath = (frameProps['jarhotload.watch.path'] || frameProps['hotload.watch.path'] || '').trim()

  const allowList = (gradleProps.includeBuilds || '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean)
  const allowSet = allowList.length ? new Set(allowList) : null

  const includedBuilds = []
  const seenBuildDirs = new Set()
  for (const relPath of parseIncludedBuildPaths(settingsText)) {
    const candidate = resolve(directory, relPath)
    const dirName = basename(candidate)
    if (allowSet && !allowSet.has(dirName)) continue
    const hasSettings = (await pathExists(join(candidate, 'settings.gradle.kts')))
      || (await pathExists(join(candidate, 'settings.gradle')))
    if (!hasSettings) continue
    let realBuildDir
    try {
      realBuildDir = await realpath(candidate)
    } catch {
      continue
    }
    if (seenBuildDirs.has(realBuildDir)) continue
    seenBuildDirs.add(realBuildDir)
    const classDirs = await collectModuleClassDirs(realBuildDir)
    includedBuilds.push({ name: basename(realBuildDir), directory: realBuildDir, classDirs })
  }

  const classDirs = [
    join(directory, 'build', 'classes', 'java', 'main'),
    ...includedBuilds.flatMap(item => item.classDirs),
  ]

  return {
    classfileEnabled,
    jarWatchEnabled,
    jarWatchPath,
    includedBuilds,
    classDirs: [...new Set(classDirs)],
  }
}

function property(text, key) {
  const line = text.split(/\r?\n/).find(value => value.trimStart().startsWith(key)
    && /^\s*[:=]/.test(value.trimStart().slice(key.length)))
  return line?.trimStart().slice(key.length).replace(/^\s*[:=]\s*/, '').trim()
}

function normalizeSafePath(rawPath) {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (!trimmed) return null
  if (!/^\/(?:[a-zA-Z0-9_.-]+\/?)*$/.test(trimmed)) return null
  if (trimmed.split('/').some(part => part === '..' || part === '.')) return null
  return trimmed.replace(/\/+$/, '') + '/'
}

function resolvePackageManagerLauncher(packageManager, envContext = null) {
  const fe = envContext?.effective?.frontend || {}
  if (packageManager === 'pnpm') return fe.pnpmBin || 'pnpm.cmd'
  if (packageManager === 'yarn') return fe.yarnBin || 'yarn.cmd'
  return fe.npmBin || 'npm.cmd'
}

function normalizePathKey(targetPath) {
  const clean = resolve(String(targetPath || '')).replace(/[\\/]+$/, '') || resolve(String(targetPath || ''))
  return process.platform === 'win32' ? clean.toLowerCase() : clean
}

function splitCommandArgs(command) {
  const tokens = String(command || '').trim().match(/(?:[^\s"']+|"[^"]*"|'[^']*')+/g) || []
  return tokens.map(token => {
    if ((token.startsWith('"') && token.endsWith('"')) || (token.startsWith("'") && token.endsWith("'"))) {
      return token.slice(1, -1)
    }
    return token
  })
}

function parsePortValue(value) {
  if (value === undefined || value === null) return undefined
  const text = String(value).trim().replace(/^["']|["']$/g, '')
  if (!/^\d+$/.test(text)) return undefined
  const port = Number(text)
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined
}

/**
 * Parse `--port` / `-p` flags from a CLI argument list or command string.
 * Repeated flags keep the last value; an explicitly invalid value produces a diagnostic instead of falling back.
 */
export function parsePortArgs(args) {
  const list = Array.isArray(args) ? args : splitCommandArgs(args)
  let present = false
  let port
  let rawValue
  let lastFlag = ''
  for (let index = 0; index < list.length; index += 1) {
    const arg = typeof list[index] === 'string' ? list[index] : ''
    let value
    let flag = ''
    if (arg === '--port' || arg === '-p') {
      present = true
      flag = arg
      value = index + 1 < list.length ? list[index + 1] : undefined
      index += 1
    } else if (arg.startsWith('--port=')) {
      present = true
      flag = '--port'
      value = arg.slice('--port='.length)
    } else if (arg.startsWith('-p=')) {
      present = true
      flag = '-p'
      value = arg.slice('-p='.length)
    } else {
      continue
    }
    lastFlag = flag
    rawValue = value
    port = parsePortValue(value)
  }
  if (!present) return { present: false, port: null, rawValue: null, diagnostic: null }
  if (port !== undefined) return { present: true, port, rawValue: rawValue ?? String(port), diagnostic: null }
  const cleanRaw = rawValue === undefined || rawValue === null ? '' : String(rawValue).trim()
  const diagnostic = cleanRaw
    ? `前端启动参数 ${lastFlag} 声明了无效端口 "${cleanRaw}"（合法范围 1-65535）`
    : `前端启动参数 ${lastFlag} 缺少有效的端口号（合法范围 1-65535）`
  return { present: true, port: null, rawValue: cleanRaw, diagnostic }
}

/**
 * Read `dev.args` port for `directory` from `eui.config.json` in `directory` or recognized `workspaceRoot`.
 */
export async function readEuiDevPort(directory, workspaceRoot = '', extraRoots = []) {
  if (!directory || typeof directory !== 'string') {
    return { present: false, port: null, diagnostic: null, configPath: null, projectKey: null }
  }
  const candidateRoots = []
  const seenRoots = new Set()
  const addRoot = rootDir => {
    if (!rootDir || typeof rootDir !== 'string') return
    const resolved = resolve(rootDir)
    const key = normalizePathKey(resolved)
    if (seenRoots.has(key)) return
    seenRoots.add(key)
    candidateRoots.push(resolved)
  }
  addRoot(directory)
  for (const extra of Array.isArray(extraRoots) ? extraRoots : []) addRoot(extra)
  if (workspaceRoot) addRoot(workspaceRoot)

  const targetKeys = new Set([normalizePathKey(directory)])
  const realDir = await realpath(directory).catch(() => null)
  if (realDir) targetKeys.add(normalizePathKey(realDir))

  for (const rootDir of candidateRoots) {
    const configPath = join(rootDir, 'eui.config.json')
    const config = parsePackageJsonSafe(await textFile(configPath))
    const projects = config?.projects
    if (!projects || typeof projects !== 'object' || Array.isArray(projects)) continue
    for (const [projectKey, entry] of Object.entries(projects)) {
      if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string' || !entry.path.trim()) continue
      const candidate = resolve(rootDir, entry.path.trim())
      let matched = targetKeys.has(normalizePathKey(candidate))
      if (!matched) {
        const candidateReal = await realpath(candidate).catch(() => null)
        if (candidateReal) matched = targetKeys.has(normalizePathKey(candidateReal))
      }
      if (!matched) continue
      const rawArgs = entry.dev?.args
      const args = Array.isArray(rawArgs)
        ? rawArgs.filter(item => typeof item === 'string')
        : (typeof rawArgs === 'string' ? splitCommandArgs(rawArgs) : [])
      const parsed = parsePortArgs(args)
      if (!parsed.present) continue
      return {
        present: true,
        port: parsed.port,
        diagnostic: parsed.diagnostic ? `${parsed.diagnostic}（${configPath} -> projects.${projectKey}.dev.args）` : null,
        configPath,
        projectKey,
      }
    }
  }
  return { present: false, port: null, diagnostic: null, configPath: null, projectKey: null }
}

async function resolveFrontendPort({ directory, workspaceRoot = '', extraRoots = [], devCommand = '', configText = '', bundler = 'vite' }) {
  const euiPort = await readEuiDevPort(directory, workspaceRoot, extraRoots)
  if (euiPort.present) {
    return {
      port: euiPort.port,
      portSource: 'eui-config',
      portDiagnostic: euiPort.diagnostic,
    }
  }

  const scriptPort = parsePortArgs(devCommand)
  if (scriptPort.present) {
    return {
      port: scriptPort.port,
      portSource: 'package-script',
      portDiagnostic: scriptPort.diagnostic,
    }
  }

  if (configText) {
    const portMatch = configText.match(/\b(?:server|devServer)\s*:\s*\{[\s\S]*?\bport\s*:\s*(\d+)(?=\s*(?:[,}\r\n]|$))/)
    if (portMatch) {
      const n = Number(portMatch[1])
      if (Number.isInteger(n) && n >= 1 && n <= 65535) {
        return { port: n, portSource: 'bundler-config', portDiagnostic: null }
      }
      return {
        port: null,
        portSource: 'bundler-config',
        portDiagnostic: `前端配置文件声明了无效端口 ${portMatch[1]}（合法范围 1-65535）`,
      }
    }
  }

  return {
    port: bundler === 'vue-cli' ? 8080 : 5173,
    portSource: 'default',
    portDiagnostic: null,
  }
}

async function inspectFrontend(backendDirectory, backendPort, envContext = null) {
  const candidate = join(dirname(backendDirectory), 'vue-web')
  let vueWebDir
  try {
    vueWebDir = await realpath(candidate)
  } catch {
    return null
  }

  const workspaceRoot = dirname(vueWebDir)
  const [pkgText, viteJsText, viteTsText, configText, hasLocalCmd, hasLocalBin, hasRootCmd, hasRootBin, pm] = await Promise.all([
    textFile(join(vueWebDir, 'package.json')),
    textFile(join(vueWebDir, 'vite.config.js')),
    textFile(join(vueWebDir, 'vite.config.ts')),
    textFile(join(vueWebDir, 'src', 'config.js')),
    pathExists(join(vueWebDir, 'node_modules', '.bin', 'vite.cmd')),
    pathExists(join(vueWebDir, 'node_modules', '.bin', 'vite')),
    pathExists(join(workspaceRoot, 'node_modules', '.bin', 'vite.cmd')),
    pathExists(join(workspaceRoot, 'node_modules', '.bin', 'vite')),
    detectFrontendPackageManager(vueWebDir, workspaceRoot, envContext),
  ])
  const viteText = viteJsText || viteTsText
  if (!pkgText || !viteText) return null

  const pkg = parsePackageJsonSafe(pkgText)
  if (!pkg) return null
  if (typeof pkg?.scripts?.dev !== 'string' || !pkg.scripts.dev.trim()) return null

  const backendServerUrl = await readViteBackendUrl(vueWebDir)
  const { port, portSource, portDiagnostic } = await resolveFrontendPort({
    directory: vueWebDir,
    workspaceRoot,
    extraRoots: pm.installDirectory ? [pm.installDirectory] : [],
    devCommand: pkg.scripts.dev,
    configText: viteText,
    bundler: 'vite',
  })

  const baseMatch = configText.match(/\bconst\s+BASEPATH\s*=.*?\|\|\s*['"]([^'"]+)['"]/)
  const basePath = normalizeSafePath(baseMatch?.[1]) ?? '/epoint-web/home/'
  const proxyMismatch = Boolean(
    backendServerUrl && backendPort && backendServerUrl.replace(/\/+$/, '') !== 'http://localhost:' + backendPort,
  )

  return {
    framework: 'frontend',
    directory: vueWebDir,
    name: 'vue-web',
    port,
    portSource,
    ...(portDiagnostic ? { portDiagnostic } : {}),
    basePath,
    url: port ? 'http://localhost:' + port + basePath : null,
    backendServerUrl,
    proxyMismatch,
    depsInstalled: Boolean(hasLocalCmd || hasLocalBin || hasRootCmd || hasRootBin),
    installDirectory: pm.installDirectory || vueWebDir,
    packageManager: pm.packageManager,
    launcher: pm.launcher,
    devScript: 'dev',
    bundler: 'vite',
  }
}

function parsePackageJsonSafe(text) {
  if (!text) return null
  try {
    const parsed = JSON.parse(String(text).replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

async function detectFrontendPackageManager(directory, workspaceRoot = '', envContext = null) {
  // 向上最多检查 2 层（且不越出 workspaceRoot）寻找 pnpm-workspace.yaml
  let probe = directory
  for (let step = 0; step < 3; step++) {
    if (workspaceRoot && probe !== workspaceRoot) {
      const rel = relative(workspaceRoot, probe)
      if (!rel || rel.startsWith('..' + sep) || isAbsolute(rel) || rel === '..') break
    }
    if (await pathExists(join(probe, 'pnpm-workspace.yaml'))) {
      return {
        packageManager: 'pnpm',
        launcher: resolvePackageManagerLauncher('pnpm', envContext),
        installDirectory: probe,
      }
    }
    if (workspaceRoot && probe === workspaceRoot) break
    const parent = dirname(probe)
    if (!parent || parent === probe) break
    probe = parent
  }

  const [hasPnpmLock, hasYarnLock] = await Promise.all([
    pathExists(join(directory, 'pnpm-lock.yaml')),
    pathExists(join(directory, 'yarn.lock')),
  ])
  if (hasPnpmLock) {
    return { packageManager: 'pnpm', launcher: resolvePackageManagerLauncher('pnpm', envContext), installDirectory: directory }
  }
  if (hasYarnLock) {
    return { packageManager: 'yarn', launcher: resolvePackageManagerLauncher('yarn', envContext), installDirectory: directory }
  }
  return { packageManager: 'npm', launcher: resolvePackageManagerLauncher('npm', envContext), installDirectory: directory }
}

async function hasInstalledFrontendDeps(directory, installDirectory) {
  const dirs = installDirectory && installDirectory !== directory ? [directory, installDirectory] : [directory]
  const binNames = ['vite.cmd', 'vite', 'vue-cli-service.cmd', 'vue-cli-service']
  for (const dir of dirs) {
    for (const bin of binNames) {
      if (await pathExists(join(dir, 'node_modules', '.bin', bin))) return true
    }
  }
  const entries = await readdir(join(directory, 'node_modules')).catch(() => [])
  return entries.some(name => name && !name.startsWith('.'))
}

function parseViteProxyTarget(configText) {
  if (!configText) return null
  const constMatch = configText.match(/\b(?:const|let|var)\s+BACKEND_SERVER_URL\s*=\s*(['"])(https?:\/\/[^'"]+)\1/)
  if (constMatch) return { url: constMatch[2].trim(), hasBackendUrlVar: true }
  const proxyMatch = configText.match(/\bproxy\s*:\s*\{[\s\S]*?\btarget\s*:\s*(['"])(https?:\/\/[^'"]+)\1/)
  if (proxyMatch) return { url: proxyMatch[2].trim(), hasBackendUrlVar: false }
  return { url: null, hasBackendUrlVar: false }
}

const FRONTEND_CONFIG_CANDIDATES = [
  'vite.config.js',
  'vite.config.ts',
  'vite.config.mjs',
  'vue.config.js',
  'nuxt.config.js',
  'nuxt.config.ts',
  'next.config.js',
  'next.config.mjs',
  'rsbuild.config.ts',
  'rsbuild.config.mjs',
]

async function hasMavenAncestorOrSelf(directory, workspaceRoot = '') {
  let probe = directory
  for (let step = 0; step < 3; step++) {
    if (workspaceRoot && probe !== workspaceRoot) {
      const rel = relative(workspaceRoot, probe)
      if (!rel || rel.startsWith('..' + sep) || isAbsolute(rel) || rel === '..') break
    }
    if (await pathExists(join(probe, 'pom.xml'))) return true
    if (workspaceRoot && probe === workspaceRoot) break
    const parent = dirname(probe)
    if (!parent || parent === probe) break
    probe = parent
  }
  return false
}

export async function inspectFrontendProject(directory, { workspaceRoot = '', extraRoots = [], envContext = null, settings = null } = {}) {
  if (await hasMavenAncestorOrSelf(directory, workspaceRoot)) return null

  const pkgText = await textFile(join(directory, 'package.json'))
  const pkg = parsePackageJsonSafe(pkgText)
  if (!pkg || !pkg.scripts || typeof pkg.scripts !== 'object') return null

  const devScript = typeof pkg.scripts.dev === 'string' && pkg.scripts.dev.trim()
    ? 'dev'
    : (typeof pkg.scripts.serve === 'string' && pkg.scripts.serve.trim() ? 'serve' : '')
  if (!devScript) return null
  const devCommand = pkg.scripts[devScript].trim()

  const existsList = await Promise.all(
    FRONTEND_CONFIG_CANDIDATES.map(name => pathExists(join(directory, name))),
  )
  const matchedCfgIdx = existsList.findIndex(Boolean)
  const configFile = matchedCfgIdx >= 0 ? FRONTEND_CONFIG_CANDIDATES[matchedCfgIdx] : null
  const isWebScript = /\b(?:vite|vue-cli-service|webpack-dev-server|nuxt|next\s+dev|rsbuild|umi)\b/i.test(devCommand)
  if (!configFile && !isWebScript) return null

  const hasWorkspaceField = Boolean(pkg.workspaces) || await pathExists(join(directory, 'pnpm-workspace.yaml'))
  if (hasWorkspaceField && !configFile) return null

  const resolvedEnv = envContext?.effective
    ? envContext
    : (settings ? await inspectEffectiveEnvironment(settings) : await inspectEffectiveEnvironment({}))

  const [configText, srcConfigText, pm] = await Promise.all([
    configFile ? textFile(join(directory, configFile)) : Promise.resolve(''),
    textFile(join(directory, 'src', 'config.js')),
    detectFrontendPackageManager(directory, workspaceRoot, resolvedEnv),
  ])

  let bundler = 'other'
  if ((configFile && configFile.startsWith('vite.config.')) || /\bvite\b/i.test(devCommand)) {
    bundler = 'vite'
  } else if (configFile === 'vue.config.js' || /\bvue-cli-service\b/i.test(devCommand)) {
    bundler = 'vue-cli'
  }

  const { port, portSource, portDiagnostic } = await resolveFrontendPort({
    directory,
    workspaceRoot,
    extraRoots: [pm.installDirectory, ...(Array.isArray(extraRoots) ? extraRoots : [])].filter(Boolean),
    devCommand,
    configText,
    bundler,
  })

  const baseSrcMatch = srcConfigText.match(/\bconst\s+BASEPATH\s*=.*?\|\|\s*['"]([^'"]+)['"]/)
  const baseViteMatch = configText.match(/\b(?:base|publicPath)\s*:\s*['"]([^'"]+)['"]/)
  const basePath = normalizeSafePath(baseSrcMatch?.[1]) ?? normalizeSafePath(baseViteMatch?.[1]) ?? '/'
  const proxyInfo = parseViteProxyTarget(configText) || { url: null, hasBackendUrlVar: false }
  const depsInstalled = await hasInstalledFrontendDeps(directory, pm.installDirectory)
  const dirName = basename(directory)

  return {
    framework: 'frontend',
    directory,
    name: dirName,
    packageName: typeof pkg.name === 'string' ? pkg.name : '',
    displayName: buildDisplayName(directory, dirName, workspaceRoot),
    mainClass: null,
    defaultProfile: null,
    profiles: [],
    port,
    portSource,
    ...(portDiagnostic ? { portDiagnostic } : {}),
    basePath,
    contextPath: basePath,
    url: port ? 'http://localhost:' + port + basePath : null,
    dbSummary: null,
    frontend: null,
    hotload: null,
    hasBootRunJvmArgs: true,
    web: {
      packageManager: pm.packageManager,
      launcher: pm.launcher,
      devScript,
      devCommand,
      bundler,
      viteConfigFile: configFile,
      backendServerUrl: proxyInfo.url,
      hasBackendUrlVar: Boolean(proxyInfo.hasBackendUrlVar),
      depsInstalled,
      installDirectory: pm.installDirectory,
      proxyMismatch: false,
      matchedBackendPort: null,
    },
  }
}

function relPartsFromScope(scopeRoot, targetDir) {
  if (!scopeRoot || !targetDir) return []
  const rel = relative(scopeRoot, targetDir)
  if (!rel || rel.startsWith('..' + sep) || isAbsolute(rel) || rel === '..') return []
  return rel.split(sep).filter(Boolean)
}

export function isContainerWorkspace(projects, scopeRoot) {
  const list = Array.isArray(projects) ? projects : []
  if (!scopeRoot || !list.length) {
    return { isContainerRoot: false, nestedBackendTopDirs: new Set(), hasRootSharedModule: false }
  }

  const backends = list.filter(p => p.framework !== 'frontend')
  const nestedBackendTopDirs = new Set()
  let hasRootSharedModule = false

  for (const item of backends) {
    const parts = relPartsFromScope(scopeRoot, item.directory)
    if (parts.length >= 2) nestedBackendTopDirs.add(parts[0])
    const ownTop = parts[0] || ''

    const sharedDirs = [
      ...(item.maven?.relatedModules || []).filter(m => !m.isAggregator).map(m => m.directory),
      ...(item.hotload?.includedBuilds || []).map(b => b.directory),
    ]
    for (const modDir of sharedDirs) {
      const modParts = relPartsFromScope(scopeRoot, modDir)
      if (modParts.length === 1 && modParts[0] !== ownTop) {
        hasRootSharedModule = true
      }
    }
  }

  const isContainerRoot = nestedBackendTopDirs.size >= 2 && !hasRootSharedModule
  return { isContainerRoot, nestedBackendTopDirs, hasRootSharedModule }
}

export function computeFolderGroups(projects, scopeRoot, fallbackTitle = '') {
  const list = Array.isArray(projects) ? projects : []
  if (!list.length) return { isContainerRoot: false, byDir: new Map() }
  const normScope = scopeRoot || ''
  const { isContainerRoot } = isContainerWorkspace(list, normScope)

  const byDir = new Map()
  const rootName = fallbackTitle || (normScope ? basename(normScope) : '')
  for (const item of list) {
    const parts = relPartsFromScope(normScope, item.directory)
    if (isContainerRoot && parts.length >= 1) {
      const groupName = parts[0]
      const groupPath = join(normScope, groupName)
      const subPath = parts.length >= 2 ? parts.slice(1, -1).join(' / ') : ''
      byDir.set(item.directory, { groupName, groupPath, subPath })
    } else {
      const groupName = rootName || basename(dirname(item.directory)) || item.name
      const groupPath = normScope || dirname(item.directory)
      const subPath = parts.length >= 2 ? parts.slice(0, -1).join(' / ') : ''
      byDir.set(item.directory, { groupName, groupPath, subPath })
    }
  }
  return { isContainerRoot, byDir }
}

function buildDisplayName(directory, name, workspaceRoot) {
  if (workspaceRoot) {
    const rel = relative(workspaceRoot, directory)
    if (rel && !rel.startsWith('..' + sep) && !isAbsolute(rel)) {
      const parts = rel.split(sep).filter(Boolean)
      const wsName = basename(workspaceRoot)
      if (parts.length >= 2) {
        const parentPart = parts.at(-2)
        const leafPart = parts.at(-1)
        return parentPart === wsName ? `${wsName} / ${leafPart}` : `${parentPart} / ${leafPart}`
      }
      if (parts.length === 1) {
        return `${wsName} / ${parts[0]}`
      }
    }
  }
  const parentName = basename(dirname(directory))
  return (name === 'epoint-web' || !workspaceRoot) && parentName && dirname(directory) !== directory
    ? `${parentName} / ${name}` : name
}

function scriptHasBootRunJvmArgs(scriptText) {
  const clean = stripKotlinComments(scriptText)
  return /\bBootRun\b[\s\S]*?\bjvmArgs\s*(?:\(|=)/.test(clean)
    || /(?:"bootRun"|'bootRun'|\bbootRun\b\s*\{)[\s\S]*?\bjvmArgs\s*(?:\(|=)/.test(clean)
}

function parseGradlePluginIds(buildText) {
  const clean = stripKotlinComments(buildText)
  const ids = []
  const pattern = /\bid\s*\(\s*["']([A-Za-z0-9._-]+)["']\s*\)/g
  let match
  while ((match = pattern.exec(clean)) !== null) {
    if (!match[1].includes('..')) ids.push(match[1])
  }
  return [...new Set(ids)]
}

function parseIncludeBuildDirs(settingsText, settingsDir) {
  const clean = stripKotlinComments(settingsText)
  const dirs = []
  const pattern = /\bincludeBuild\s*\(\s*["']([^"']+)["']\s*\)/g
  let match
  while ((match = pattern.exec(clean)) !== null) {
    const rel = match[1].trim()
    if (rel) dirs.push(resolve(settingsDir, rel))
  }
  return [...new Set(dirs)]
}

async function detectF10BootRunJvmArgs(directory, buildText, localSettingsText = '') {
  if (scriptHasBootRunJvmArgs(buildText)) return true
  const pluginIds = parseGradlePluginIds(buildText)
  let current = directory
  for (let depth = 0; depth <= 2; depth++) {
    const isSelf = depth === 0
    const settingsText = isSelf
      ? localSettingsText
      : (await textFile(join(current, 'settings.gradle.kts')) || await textFile(join(current, 'settings.gradle')))
    if (!isSelf) {
      const rootBuild = await textFile(join(current, 'build.gradle.kts')) || await textFile(join(current, 'build.gradle'))
      if (rootBuild && scriptHasBootRunJvmArgs(rootBuild)) return true
    }
    if (settingsText) {
      const logicDirs = [...new Set([...parseIncludeBuildDirs(settingsText, current), join(current, 'buildSrc')])]
      for (const logicDir of logicDirs) {
        for (const pluginId of pluginIds) {
          for (const candidate of [
            join(logicDir, 'src', 'main', 'kotlin', `${pluginId}.gradle.kts`),
            join(logicDir, 'src', 'main', 'groovy', `${pluginId}.gradle`),
          ]) {
            const pluginScript = await textFile(candidate)
            if (pluginScript && scriptHasBootRunJvmArgs(pluginScript)) return true
          }
        }
      }
      break
    }
    const parent = dirname(current)
    if (!parent || parent === current) break
    current = parent
  }
  return false
}

async function inspectF10Project(directory, { workspaceRoot = '', envContext = null } = {}) {
  const build = await textFile(join(directory, 'build.gradle.kts'))
  const usesPackagingDsl = /^\s*epointWebPackaging\s*\{/m.test(build)
  const configuresPackagingExtension = /^\s*extensions\.configure\s*<\s*(?:buildlogic\.)?WebPackagingExtension\s*>\s*\{/m.test(build)
  if (!usesPackagingDsl && !configuresPackagingExtension) return null

  const [settings, entries, application, jdbcText, gradlePropsText, framePropsText, f10Toolchain] = await Promise.all([
    textFile(join(directory, 'settings.gradle.kts')),
    readdir(join(directory, 'gradle', 'package-profiles'), { withFileTypes: true })
      .catch(error => {
        if (error.code === 'ENOENT') return []
        throw error
      }),
    textFile(join(directory, 'src', 'main', 'resources', 'application.properties')),
    textFile(join(directory, 'src', 'main', 'resources', 'jdbc.properties')),
    textFile(join(directory, 'gradle.properties')),
    textFile(join(directory, 'src', 'main', 'resources', 'epointframe.properties')),
    detectF10Toolchain(directory, workspaceRoot, envContext),
  ])

  const name = settings.match(/^\s*rootProject\.name\s*=\s*"([^"]+)"/m)?.[1] ?? basename(directory)
  const parentName = basename(dirname(directory))
  const displayName = name === 'epoint-web' && parentName && dirname(directory) !== directory
    ? `${parentName} / ${name}` : name

  const defaultProfile = build.match(/^\s*packageProfile\.set\("([a-z0-9-]+)"\)/m)?.[1] ?? null
  const mainClass = build.match(/^\s*mainClass\.set\("([\w.$]+)"\)/m)?.[1] ?? 'com.epoint.FrameEsfApplication'
  const profiles = entries.filter(entry => entry.isFile() && entry.name.endsWith('.gradle.kts'))
    .map(entry => entry.name.slice(0, -'.gradle.kts'.length))
    .filter(item => PROFILE_NAME.test(item))
    .sort()

  const rawPort = property(application, 'server.port') ?? '8080'
  const port = /^\d+$/.test(rawPort) && Number(rawPort) > 0 && Number(rawPort) <= 65535 ? Number(rawPort) : null
  const rawPath = property(application, 'server.servlet.context-path') ?? '/'
  const contextPath = normalizeSafePath(rawPath)
  const url = port && contextPath ? 'http://localhost:' + port + contextPath : null

  const jdbcProps = parseProperties(jdbcText)
  const dbSummary = summarizeJdbcUrl(jdbcProps.url ?? '')
  const [frontend, hotload, hasBootRunJvmArgs] = await Promise.all([
    inspectFrontend(directory, port, envContext),
    inspectHotload(directory, settings, gradlePropsText, framePropsText),
    detectF10BootRunJvmArgs(directory, build, settings),
  ])

  return {
    framework: 'f10',
    directory,
    name,
    displayName,
    mainClass,
    defaultProfile,
    profiles,
    port,
    contextPath,
    url,
    dbSummary,
    frontend,
    hotload,
    f10: {
      toolchain: f10Toolchain,
    },
    hasBootRunJvmArgs,
  }
}

async function inspectF9Project(directory, {
  workspaceRoot = '', pomText = null, pom = null, envContext, resolveParents,
} = {}) {
  const rawPom = pomText ?? await textFile(join(directory, 'pom.xml'))
  if (!rawPom) return null
  const parsedPom = pom ?? parsePomMetadata(rawPom, { rawCoordinates: true })
  if (!parsedPom || parsedPom.packaging !== 'war' || (!parsedPom.hasTomcat7Plugin && !parsedPom.parentArtifactId)) return null

  const webXmlPath = join(directory, 'src', 'main', 'webapp', 'WEB-INF', 'web.xml')
  const cleanPom = stripXmlComments(rawPom)
  const cleanWebXml = stripXmlComments(await textFile(webXmlPath))
  const looksLikeEpoint = /epoint/i.test(cleanPom)
    || /EpointDispatcherServlet|EnvironmentLoaderListener|SpringBootContextLoaderListener|ContextLoaderListener/.test(cleanWebXml)
  if (!looksLikeEpoint) return null

  const toolchain = await detectF9Toolchain(directory, workspaceRoot, envContext)
  const parentModel = await resolveParents(directory, parsedPom, toolchain)
  const inheritedTomcat = !parsedPom.hasTomcat7Plugin || parsedPom.declaredTomcat
    ? parentModel.tomcat : null
  const tomcat7Inherited = Boolean(inheritedTomcat?.inheritable)
  const tomcat = mergeTomcat(inheritedTomcat, parsedPom.declaredTomcat)
  if (!parsedPom.hasTomcat7Plugin && !tomcat) return null
  const [jdbcText, hasAppProps, hasAppMicroProps, hasRebelXml] = await Promise.all([
    textFile(join(directory, 'src', 'main', 'resources', 'jdbc.properties')),
    pathExists(join(directory, 'src', 'main', 'resources', 'application.properties')),
    pathExists(join(directory, 'src', 'main', 'resources', 'application-micro.properties')),
    pathExists(join(directory, 'src', 'main', 'resources', 'rebel.xml')),
  ])
  const name = parsedPom.artifactId || basename(directory)
  const displayName = buildDisplayName(directory, name, workspaceRoot)
  const properties = { ...parentModel.properties, ...parsedPom.properties }
  const placeholderCtx = { artifactId: name, properties }
  const tomcatPort = tomcat?.port ?? parsedPom.tomcatPluginPort
  const tomcatPath = tomcat?.path ?? parsedPom.tomcatPluginPath
  const tomcatPortProperty = tomcat7Inherited ? inheritedTomcatProperty(tomcatPort, 'maven.tomcat.port') : ''
  const tomcatPathProperty = tomcat7Inherited ? inheritedTomcatProperty(tomcatPath, 'maven.tomcat.path') : ''

  const rawPluginPort = resolvePomPlaceholders(tomcatPort, placeholderCtx)
  const rawPropPort = resolvePomPlaceholders(properties['maven.tomcat.port'], placeholderCtx)
  let rawPort = '8080'
  let tomcatPortSource = 'default'
  if (rawPluginPort) {
    rawPort = rawPluginPort
    tomcatPortSource = tomcatPortProperty ? 'property' : 'plugin'
  } else if (rawPropPort) {
    rawPort = rawPropPort
    tomcatPortSource = 'property'
  }
  const port = /^\d+$/.test(rawPort) && Number(rawPort) > 0 && Number(rawPort) <= 65535 ? Number(rawPort) : null

  const rawPluginPath = resolvePomPlaceholders(tomcatPath, placeholderCtx)
  const rawPropPath = resolvePomPlaceholders(properties['maven.tomcat.path'], placeholderCtx)
  let rawPath = '/' + name
  let tomcatPathSource = 'default'
  if (rawPluginPath) {
    rawPath = rawPluginPath
    tomcatPathSource = tomcatPathProperty ? 'property' : 'plugin'
  } else if (rawPropPath) {
    rawPath = rawPropPath
    tomcatPathSource = 'property'
  }
  const contextPath = normalizeSafePath(rawPath)
  const url = port && contextPath ? 'http://localhost:' + port + contextPath : null

  const profiles = parsedPom.profiles.map(p => p.id).sort()
  const defaultProfile = parsedPom.profiles.find(p => p.activeByDefault)?.id ?? null
  const profileMainClasses = {}
  for (const p of parsedPom.profiles) {
    if (p.bootClass) profileMainClasses[p.id] = p.bootClass
  }

  const hasSpringBoot = /SpringBootContextLoaderListener/.test(cleanWebXml)
  const ctxLocMatch = cleanWebXml.match(/<param-name>\s*contextConfigLocation\s*<\/param-name>\s*<param-value>\s*([^<]+?)\s*<\/param-value>/)
  const ctxLocation = ctxLocMatch ? ctxLocMatch[1].trim() : ''
  let mainClass = defaultProfile && profileMainClasses[defaultProfile] ? profileMainClasses[defaultProfile] : ''
  if (!mainClass && ctxLocation && /^[a-zA-Z_][\w.$]*$/.test(ctxLocation) && !/\.xml$/i.test(ctxLocation)) {
    mainClass = ctxLocation
  }
  if (!mainClass && hasSpringBoot) mainClass = 'com.epoint.FrameWebApplication'

  const jdbcProps = parseProperties(jdbcText)
  const dbSummary = summarizeJdbcUrl(jdbcProps.url ?? '')
  const frontend = await inspectFrontend(directory, port, envContext)

  const coordinateContext = pomCoordinateContext(parsedPom, properties)
  const parentCoord = parsedPom.parentGroupId && parsedPom.parentArtifactId
    ? resolvePomPlaceholders(`${parsedPom.parentGroupId}:${parsedPom.parentArtifactId}`, coordinateContext) : null
  const dependencyCoords = dependencyCoordinates(parsedPom, parentModel.properties)
  const dependencyCoordsByProfile = Object.fromEntries(profiles.map(id => [id, dependencyCoordinates(parsedPom, parentModel.properties, id)]))

  return {
    framework: 'f9',
    directory,
    name,
    displayName,
    mainClass: mainClass || null,
    profileMainClasses,
    defaultProfile,
    profiles,
    port,
    contextPath,
    url,
    dbSummary,
    frontend,
    hotload: null,
    hasBootRunJvmArgs: true,
    maven: {
      groupId: resolvePomPlaceholders(parsedPom.groupId, coordinateContext),
      artifactId: resolvePomPlaceholders(name, coordinateContext),
      version: parsedPom.version,
      sourceDirectory: resolveMavenBuildPaths({
        ...parsedPom, properties, buildDirectory: parsedPom.buildDirectory || parentModel.buildDirectory,
        sourceDirectory: parsedPom.sourceDirectory || parentModel.sourceDirectory,
      }, directory).sourceDirectory,
      ...(tomcat7Inherited ? { tomcat7Inherited, tomcatPortProperty, tomcatPathProperty } : {}),
      hasSpringBoot,
      tomcatPortSource,
      tomcatPathSource,
      rawTomcatPath: rawPath,
      hasApplicationProps: hasAppProps,
      hasApplicationMicroProps: hasAppMicroProps,
      hasRebelXml,
      parentCoord,
      dependencyCoords,
      dependencyCoordsByProfile,
      parentAggregator: null,
      relatedModules: [],
      toolchain,
    },
  }
}

async function scanWorkspaceForMaven(root, envContext, resolveParents) {
  const byCoord = new Map()
  const byDir = new Map()
  const aggregators = []
  const projects = []
  const frontendCandidates = []
  const visited = new Set()
  // An F9 project directly under a drive can fall back to that drive as its scan root.
  const queue = relative(root, parse(root).root) === '' ? [] : [{ candidate: root, depth: 0 }]

  let visitedCount = 0
  async function processTask({ candidate, depth }) {
    let dir
    try {
      dir = await realpath(candidate)
    } catch {
      return
    }
    const rel = relative(root, dir)
    if (rel.startsWith('..' + sep) || isAbsolute(rel) || rel === '..') return
    if (visited.has(dir) || visitedCount >= MAX_VISITED_DIRS) return
    visited.add(dir)
    if (rel) visitedCount++

    const f10 = rel && await inspectF10Project(dir, { workspaceRoot: root, envContext })
    if (f10) {
      projects.push(f10)
      return
    }

    const pomText = await textFile(join(dir, 'pom.xml'))
    if (pomText) {
      const pom = parsePomMetadata(pomText, { rawCoordinates: true })
      if (pom && (rel || pom.packaging === 'pom')) {
        const f9 = rel && await inspectF9Project(dir, { workspaceRoot: root, pomText, pom, envContext, resolveParents })
        if (f9) {
          projects.push(f9)
          return
        }
        const inherited = pomText.includes('${') && pom.parentArtifactId
          ? await resolveParents(dir, pom, envContext.effective.f9 || {}) : null
        const properties = { ...inherited?.properties, ...pom.properties }
        const context = pomCoordinateContext(pom, properties)
        const groupId = resolvePomPlaceholders(pom.groupId, context)
        const artifactId = resolvePomPlaceholders(pom.artifactId, context)
        const coord = groupId && artifactId ? `${groupId}:${artifactId}` : ''
        const isAggregator = pom.packaging === 'pom' && pom.modules.length > 0
        const hasRebelXml = !isAggregator && await pathExists(join(dir, 'src', 'main', 'resources', 'rebel.xml'))
        const node = {
          directory: dir,
          coord,
          groupId,
          artifactId,
          packaging: pom.packaging,
          ...resolveMavenBuildPaths({ ...pom, artifactId, properties }, dir),
          isAggregator,
          hasRebelXml,
          parentCoord: pom.parentGroupId && pom.parentArtifactId
            ? resolvePomPlaceholders(`${pom.parentGroupId}:${pom.parentArtifactId}`, context) : null,
          dependencyCoords: dependencyCoordinates(pom, inherited?.properties),
          modules: pom.modules,
        }
        if (coord) {
          const arr = byCoord.get(coord)
          if (arr) arr.push(node)
          else byCoord.set(coord, [node])
        }
        byDir.set(dir, node)
        if (isAggregator) aggregators.push(node)
        if (pom.packaging !== 'pom' && pom.modules.length === 0) {
          return
        }
      }
    }

    const fe = rel && await inspectFrontendProject(dir, { workspaceRoot: root, envContext })
    if (fe) {
      frontendCandidates.push(fe)
      return
    }

    if (depth < MAX_SCAN_DEPTH) {
      const subEntries = await readdir(dir, { withFileTypes: true }).catch(() => [])
      for (const entry of subEntries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_SCAN_DIRS.has(entry.name)) continue
        queue.push({ candidate: join(dir, entry.name), depth: depth + 1 })
      }
    }
  }

  let activeWorkers = 0
  await new Promise(resolveAll => {
    function pump() {
      while (activeWorkers < SCAN_CONCURRENCY && queue.length > 0 && visitedCount < MAX_VISITED_DIRS) {
        const task = queue.shift()
        activeWorkers++
        processTask(task).finally(() => {
          activeWorkers--
          if (queue.length > 0 && visitedCount < MAX_VISITED_DIRS) {
            pump()
          } else if (activeWorkers === 0) {
            resolveAll()
          }
        })
      }
      if (activeWorkers === 0 && (queue.length === 0 || visitedCount >= MAX_VISITED_DIRS)) {
        resolveAll()
      }
    }
    pump()
  })

  await Promise.all(aggregators.map(async agg => {
    agg.moduleArgByDir = new Map()
    await Promise.all(agg.modules.map(async modPath => {
      const resolvedModDir = await realpath(resolve(agg.directory, modPath)).catch(() => null)
      if (resolvedModDir) agg.moduleArgByDir.set(resolvedModDir, modPath)
    }))
  }))

  return { projects, frontendCandidates, byCoord, byDir, aggregators }
}

function sharedPrefixLen(dirA, dirB) {
  const partsA = String(dirA || '').toLowerCase().split(sep).filter(Boolean)
  const partsB = String(dirB || '').toLowerCase().split(sep).filter(Boolean)
  let i = 0
  while (i < partsA.length && i < partsB.length && partsA[i] === partsB[i]) i++
  return i
}

function pickClosestMavenNode(byCoord, coord, targetDir) {
  const list = byCoord.get(coord)
  if (!list || !list.length) return null
  if (list.length === 1) return list[0]
  let best = list[0]
  let bestScore = sharedPrefixLen(list[0].directory, targetDir)
  for (let i = 1; i < list.length; i++) {
    const score = sharedPrefixLen(list[i].directory, targetDir)
    if (score > bestScore) {
      best = list[i]
      bestScore = score
    }
  }
  return best
}

function findSyncReactor(orderedModules, aggregatorsByModule) {
  const firstSource = orderedModules.findIndex(mod => mod.packaging !== 'pom')
  if (firstSource < 0 || orderedModules.length - firstSource < 2) return undefined
  const sources = orderedModules.slice(firstSource)
  // The merged build installs POMs first. Preserve the previous order if a POM needs a source artifact.
  if (sources.some(mod => mod.packaging === 'pom')) return undefined
  const ancestors = sources.map(({ directory }) => {
    const queue = [directory]
    const found = new Set()
    for (const dir of queue) {
      for (const agg of aggregatorsByModule.get(dir) || []) {
        if (agg.directory === directory || found.has(agg)) continue
        found.add(agg)
        queue.push(agg.directory)
      }
    }
    return found
  })
  for (const agg of ancestors[0]) {
    if (!ancestors.every(parents => parents.has(agg))) continue
    const moduleArgs = sources.map(mod => relative(agg.directory, mod.directory).split(sep).join('/'))
    if (moduleArgs.every(arg => arg && !isAbsolute(arg) && !arg.includes(','))) {
      return { directory: agg.directory, moduleArgs }
    }
  }
  return undefined
}

function attachMavenTopology(f9Projects, { byCoord, aggregators }) {
  const aggregatorsByModule = new Map()
  for (const agg of aggregators) {
    for (const directory of agg.moduleArgByDir.keys()) {
      if (!aggregatorsByModule.has(directory)) aggregatorsByModule.set(directory, [])
      aggregatorsByModule.get(directory).push(agg)
    }
  }

  for (const war of f9Projects) {
    if (war.framework !== 'f9') continue
    const { dependencyCoordsByProfile, ...maven } = war.maven
    const topologyFor = dependencies => findMavenTopology(war, dependencies, byCoord, aggregators, aggregatorsByModule)
    war.maven = {
      ...maven,
      ...topologyFor(maven.dependencyCoords),
      profileTopologies: Object.fromEntries(Object.entries(dependencyCoordsByProfile).map(([id, dependencies]) => [
        id, topologyFor(dependencies),
      ])),
    }
  }
}

function findMavenTopology(war, dependencyCoords, byCoord, aggregators, aggregatorsByModule) {
  const warCoord = war.maven.groupId && war.maven.artifactId ? `${war.maven.groupId}:${war.maven.artifactId}` : ''
  const reachable = new Map()
  const seedQueue = [
    ...(war.maven.parentCoord ? [war.maven.parentCoord] : []),
    ...dependencyCoords,
  ]

  while (seedQueue.length > 0) {
    const coord = seedQueue.shift()
    if (!coord || coord === warCoord || reachable.has(coord)) continue
    const node = pickClosestMavenNode(byCoord, coord, war.directory)
    if (!node || node.directory === war.directory) continue
    reachable.set(coord, node)
    if (node.parentCoord) seedQueue.push(node.parentCoord)
    for (const depCoord of node.dependencyCoords) seedQueue.push(depCoord)
  }

  const moduleNodes = [...reachable.values()]
  if (!moduleNodes.length) {
    return { relatedModules: [], parentAggregator: null }
  }

  const moduleSet = new Set(moduleNodes.map(m => m.coord))
  const inDegree = new Map()
  const dependents = new Map()
  for (const mod of moduleNodes) {
    inDegree.set(mod.coord, 0)
    dependents.set(mod.coord, [])
  }
  for (const mod of moduleNodes) {
    const localRefs = new Set([
      ...(mod.parentCoord ? [mod.parentCoord] : []),
      ...mod.dependencyCoords,
    ].filter(c => c !== mod.coord && moduleSet.has(c)))
    inDegree.set(mod.coord, localRefs.size)
    for (const refCoord of localRefs) {
      dependents.get(refCoord).push(mod.coord)
    }
  }

  const compareCoords = (a, b) => {
    const aPom = reachable.get(a)?.packaging === 'pom' ? 0 : 1
    const bPom = reachable.get(b)?.packaging === 'pom' ? 0 : 1
    if (aPom !== bPom) return aPom - bPom
    return a.localeCompare(b)
  }

  const ready = moduleNodes
    .filter(mod => inDegree.get(mod.coord) === 0)
    .map(mod => mod.coord)
    .sort(compareCoords)
  const orderedCoords = []
  while (ready.length > 0) {
    const current = ready.shift()
    orderedCoords.push(current)
    for (const nextCoord of dependents.get(current) || []) {
      const nextDeg = inDegree.get(nextCoord) - 1
      inDegree.set(nextCoord, nextDeg)
      if (nextDeg === 0) {
        ready.push(nextCoord)
        ready.sort(compareCoords)
      }
    }
  }
  const hasDependencyCycle = orderedCoords.length < moduleNodes.length
  if (hasDependencyCycle) {
    const seen = new Set(orderedCoords)
    for (const mod of moduleNodes.slice().sort((a, b) => a.artifactId.localeCompare(b.artifactId))) {
      if (!seen.has(mod.coord)) orderedCoords.push(mod.coord)
    }
  }

  const orderedModules = orderedCoords.map(coord => reachable.get(coord))
  let parentAggregator = null
  for (const agg of aggregators) {
    const reactorModules = orderedModules[0] === agg ? orderedModules.slice(1) : orderedModules
    if (reactorModules.length && reactorModules.every(mod => !mod.isAggregator && agg.moduleArgByDir?.has(mod.directory))) {
      parentAggregator = {
        directory: agg.directory,
        name: basename(agg.directory),
        moduleArgs: reactorModules.map(mod => agg.moduleArgByDir.get(mod.directory)),
      }
      break
    }
  }

  const syncReactor = !parentAggregator && !hasDependencyCycle
    ? findSyncReactor(orderedModules, aggregatorsByModule) : undefined
  const relatedModules = orderedModules.map(mod => ({
    name: mod.artifactId,
    groupId: mod.groupId,
    artifactId: mod.artifactId,
    version: mod.version,
    classesDirectory: mod.classesDirectory,
    sourceDirectory: mod.sourceDirectory,
    packaging: mod.packaging,
    isAggregator: mod.isAggregator,
    directory: mod.directory,
    hasRebelXml: mod.hasRebelXml,
  }))
  return { relatedModules, parentAggregator, ...(syncReactor ? { syncReactor } : {}) }
}

export function withF9MavenProfile(project, profile) {
  const profiles = project.maven?.profileTopologies
  if (!profile || !profiles || !Object.hasOwn(profiles, profile)) return project
  return { ...project, maven: { ...project.maven, syncReactor: undefined, ...profiles[profile] } }
}

export async function inspectProject(directory, options = {}) {
  const envContext = options.envContext?.effective
    ? options.envContext
    : await inspectEffectiveEnvironment(options.settings || {})
  const f10 = await inspectF10Project(directory, { ...options, envContext })
  if (f10) return f10

  const resolveParents = createMavenParentResolver()
  const f9 = await inspectF9Project(directory, { ...options, envContext, resolveParents })
  if (f9) {
    const scopeRoot = options.workspaceRoot && relative(directory, options.workspaceRoot) !== ''
      ? options.workspaceRoot : dirname(directory)
    if (relative(directory, scopeRoot) !== '') {
      const index = await scanWorkspaceForMaven(scopeRoot, envContext, resolveParents).catch(() => null)
      if (index) attachMavenTopology([f9], index)
    }
    return f9
  }

  return inspectFrontendProject(directory, { ...options, envContext })
}

function selectWorkspaceFrontends(backends, frontendCandidates, root) {
  if (!frontendCandidates.length) return []
  if (!backends.length) return frontendCandidates

  const { isContainerRoot, nestedBackendTopDirs } = isContainerWorkspace(backends, root)
  if (isContainerRoot) {
    return frontendCandidates.filter(fe => {
      const parts = relPartsFromScope(root, fe.directory)
      return parts.length >= 2 && nestedBackendTopDirs.has(parts[0])
    })
  }
  return frontendCandidates
}

async function groupF10Frontends(backends, frontends) {
  const roots = new Set(backends.filter(app => app.framework === 'f10').map(app => dirname(app.directory)))
  const modules = new Set()
  for (const root of roots) {
    const config = parsePackageJsonSafe(await textFile(join(root, 'eui.config.json')))
    const entries = new Map()
    const allEntries = new Map()
    for (const [key, entry] of Object.entries(config?.projects || {})) {
      if (typeof entry?.path === 'string' && entry.path.trim()) {
        const dirKey = normalizePathKey(resolve(root, entry.path.trim()))
        allEntries.set(dirKey, key)
        if (entry.adapter === 'frontend') entries.set(dirKey, key)
      }
    }
    const members = frontends.filter(app =>
      app.web.installDirectory === root || allEntries.has(normalizePathKey(app.directory)),
    )
    if (!members.length) continue
    for (const app of members) {
      if (app.portSource !== 'eui-config' && allEntries.has(normalizePathKey(app.directory))) {
        const euiPort = await readEuiDevPort(app.directory, root)
        if (euiPort.present) {
          app.port = euiPort.port
          app.portSource = 'eui-config'
          app.url = euiPort.port ? 'http://localhost:' + euiPort.port + (app.basePath || '/') : null
          if (euiPort.diagnostic) app.portDiagnostic = euiPort.diagnostic
          else delete app.portDiagnostic
        }
      }
    }
    const host = members.find(app => entries.get(normalizePathKey(app.directory)) === 'frontend')
      || members.find(app => !entries.has(normalizePathKey(app.directory)) && normalizePathKey(app.directory) === normalizePathKey(join(root, 'frontend')))
    if (!host) continue
    const pkg = parsePackageJsonSafe(await textFile(join(host.directory, 'package.json')))
    const children = []
    for (const app of members) {
      if (app === host) continue
      // Explicit launch entries remain applications even if the host also imports them.
      if (entries.has(normalizePathKey(app.directory))) {
        app.f10Frontend = { primary: false, modules: [] }
      } else if (app.packageName && String(pkg?.dependencies?.[app.packageName]).startsWith('workspace:')) {
        children.push({ name: app.name, directory: app.directory })
        modules.add(app)
      }
    }
    host.f10Frontend = { primary: true, modules: children.sort((a, b) => a.name.localeCompare(b.name)) }
  }
  return frontends.filter(app => !modules.has(app))
}

export async function discoverProjects(cwd, options = {}) {
  if (!cwd || !isAbsolute(cwd)) return []
  const root = await realpath(cwd)
  const envContext = options.envContext?.effective
    ? options.envContext
    : await inspectEffectiveEnvironment(options.settings || {})

  const currentF10 = await inspectF10Project(root, { workspaceRoot: '', envContext })
  if (currentF10) return [currentF10]

  const resolveParents = createMavenParentResolver()
  const currentF9 = await inspectF9Project(root, { workspaceRoot: '', envContext, resolveParents })
  if (currentF9) {
    const parentRoot = dirname(root)
    if (parentRoot && parentRoot !== root) {
      const index = await scanWorkspaceForMaven(parentRoot, envContext, resolveParents).catch(() => null)
      if (index) attachMavenTopology([currentF9], index)
    }
    return [currentF9]
  }

  const currentFe = await inspectFrontendProject(root, { workspaceRoot: '', envContext })
  if (currentFe) return [currentFe]

  const index = await scanWorkspaceForMaven(root, envContext, resolveParents)
  const f9Projects = index.projects.filter(p => p.framework === 'f9')
  if (f9Projects.length > 0) attachMavenTopology(f9Projects, index)
  await attachF9StartupHints(f9Projects)

  const selectedFrontends = selectWorkspaceFrontends(index.projects, index.frontendCandidates || [], root)
  const seenDirs = new Set(index.projects.map(p => p.directory))
  const combined = [...index.projects]
  for (const fe of await groupF10Frontends(index.projects, selectedFrontends)) {
    if (!seenDirs.has(fe.directory)) {
      seenDirs.add(fe.directory)
      combined.push(fe)
    }
  }

  return combined.sort((a, b) => {
    const aOrder = a.framework === 'frontend' ? 1 : 0
    const bOrder = b.framework === 'frontend' ? 1 : 0
    if (aOrder !== bOrder) return aOrder - bOrder
    return (a.displayName || a.name).localeCompare(b.displayName || b.name)
  })
}
