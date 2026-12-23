import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { pomElements, readLocalRepository, xmlChild as child } from './maven-xml.js'
import { parsePomMetadata, resolvePomPlaceholders } from './maven-model.js'

const runFile = promisify(execFile)
const SKIP_PROPERTY = 'org.apache.catalina.startup.ContextConfig.jarsToSkip'

// 只用 Maven 记录过的本工程主源码判断，不能从生成类、依赖或匿名内部类反推源码已删除。
export async function findStaleF9Source(directory) {
  const target = join(directory, 'target')
  const src = join(directory, 'src', 'main', 'java')
  const list = join(target, 'maven-status', 'maven-compiler-plugin', 'compile', 'default-compile', 'inputFiles.lst')
  const inputs = await readFile(list, 'utf8').catch(() => '')
  if (!inputs || !(await lstat(target).catch(() => null))?.isDirectory()) return
  const files = await readdir(src, { recursive: true }).catch(() => null)
  if (!files) return
  const current = new Set(files)
  for (const input of inputs.split(/\r?\n/)) {
    if (!isAbsolute(input) || !input.endsWith('.java')) continue
    const path = relative(src, input)
    if (isAbsolute(path) || path.startsWith('..') || current.has(path)) continue
    const output = join(target, 'classes', path.slice(0, -5) + '.class')
    if (!(await stat(output).catch(() => null))?.isFile()) continue
    // 再核一次，目录读取失败、权限问题和仅大小写不同都不能触发 clean。
    if (await stat(input).then(() => false, error => error.code === 'ENOENT')) return path
  }
}

export function normalizeSkipJars(value = []) {
  if (!Array.isArray(value) || value.some(name => typeof name !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9._+-]*\.jar$/i.test(name))) {
    throw new Error('请填写完整 JAR 文件名，不支持目录、通配符或其他参数')
  }
  return [...new Set(value)]
}

async function optionalText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return ''
  }
}

// 与实际 Maven 子进程使用同一份 settings 和本地仓库，无法确定时走正常启动。
async function mavenContext(cwd, toolchain, options, baseEnv = process.env) {
  const home = homedir()
  const user = await optionalText(resolve(cwd, toolchain.mavenSettings || join(home, '.m2/settings.xml')))
  const global = isAbsolute(toolchain.mavenBin)
    ? await optionalText(join(dirname(dirname(toolchain.mavenBin)), 'conf/settings.xml')) : ''
  const explicit = options.map(option => option.replaceAll('"', '').replaceAll("'", ''))
    .findLast(option => option.startsWith('-Dmaven.repo.local='))?.slice('-Dmaven.repo.local='.length)
  const configured = explicit || readLocalRepository(user) || readLocalRepository(global) || join(home, '.m2/repository')
  const path = configured.replace(/\$\{(user\.home|env\.[^}]+)\}/g, (raw, name) =>
    name === 'user.home' ? home : (baseEnv[name.slice(4)] || raw))
  if (/\$\{/.test(path)) throw new Error('无法确定 Maven 本地仓库')
  return { repository: resolve(cwd, path), user, global }
}

function artifactPath(repository, group, artifact, version) {
  if (!/^[\w-]+(?:\.[\w-]+)*$/.test(group) || !/^[\w-][\w.-]*$/.test(artifact)
    || !/^[\w+-][\w.+-]*$/.test(version)) throw new Error('无法确定 Maven 依赖版本')
  return join(repository, ...group.split('.'), artifact, version, artifact + '-' + version)
}

async function pomChain(file, repository, profile) {
  const chain = []
  while (file) {
    if (chain.length >= 32 || chain.some(pom => pom.file === file)) throw new Error('无法解析 Maven 父工程')
    const text = await readFile(file, 'utf8')
    const pom = parsePomMetadata(text)
    if (!pom?.artifactId) throw new Error('无法解析 Maven 工程')
    const active = pom.profiles.filter(item => profile ? item.id === profile : item.activeByDefault)
    chain.push({ file, text, properties: Object.assign({}, pom.properties, ...active.map(item => item.properties)) })
    if (!pom.parentArtifactId) break
    const [group, artifact, version] = [pom.parentGroupId, pom.parentArtifactId, pom.parentVersion]
      .map(value => resolvePomPlaceholders(value, pom))
    if (pom.parentRelativePath) {
      let relative = resolve(dirname(file), pom.parentRelativePath)
      const source = await optionalText(relative).catch(error => {
        if (error.code !== 'EISDIR') throw error
        relative = join(relative, 'pom.xml')
        return optionalText(relative)
      })
      const local = parsePomMetadata(source)
      if (local && local.groupId === group && local.artifactId === artifact && local.version === version) {
        file = relative
        continue
      }
    }
    file = artifactPath(repository, group, artifact, version) + '.pom'
  }
  return chain
}

function value(text, node, name) {
  const element = child(node, name)
  return element ? text.slice(element.openEnd, element.close).trim() : ''
}

// 只缓存可核实的直接依赖。传递依赖、由 BOM 决定的版本等仍交给 Maven 判断。
export async function jrebelCacheKey(run, toolchain, options, modules, baseEnv = process.env) {
  const context = await mavenContext(run.cwd, toolchain, options, baseEnv)
  const chain = await pomChain(join(run.cwd, 'pom.xml'), context.repository, run.selectedProfile)
  const text = chain[0].text
  const root = child(pomElements(text), 'project')
  const declared = child(root, 'dependencies')?.children || []
  const properties = Object.assign({}, ...chain.map(item => item.properties).reverse())
  const hash = createHash('sha256')
  hash.update(JSON.stringify([run.cwd, run.selectedProfile, run.project.maven.relatedModules, toolchain,
    options, context, chain, baseEnv.MAVEN_ARGS, baseEnv.MAVEN_CONFIG]))
  const configs = await Promise.all(['maven.config', 'jvm.config', 'extensions.xml']
    .map(file => optionalText(join(run.cwd, '.mvn', file))))
  hash.update(JSON.stringify(configs))
  for (const module of modules) {
    if (!declared.some(dep => ['groupId', 'artifactId', 'version'].every(name =>
      resolvePomPlaceholders(value(text, dep, name), { properties }) === module[name]))) return null
    const local = artifactPath(context.repository, module.groupId, module.artifactId, module.version)
    // 同一 SNAPSHOT 坐标也可能被本地 install 替换。只校验参与热加载的 JAR。
    for await (const chunk of createReadStream(local + '.jar')) hash.update(chunk)
    hash.update(await readFile(local + '.pom'))
    hash.update(JSON.stringify(await pomChain(join(module.directory, 'pom.xml'), context.repository, '')))
  }
  return hash.digest('hex')
}

function embedVersion(text, parent, properties) {
  const core = child(parent, 'dependencies')?.children.find(dep =>
    value(text, dep, 'groupId') === 'org.apache.tomcat.embed' && value(text, dep, 'artifactId') === 'tomcat-embed-core')
  return resolvePomPlaceholders(value(text, core, 'version'), { properties })
}

// Tomcat 插件可显式覆盖 embed-core。未覆盖时从本地插件及其父 POM 取版本。
async function tomcatCore(cwd, repository, profile) {
  const chain = await pomChain(join(cwd, 'pom.xml'), repository, profile)
  const props = Object.assign({}, ...chain.map(item => item.properties).reverse())
  let pluginVersion = ''
  let core = ''
  for (const { text } of chain) {
    const project = child(pomElements(text), 'project')
    const build = child(project, 'build')
    for (const section of [build, child(build, 'pluginManagement')]) {
      const plugin = child(section, 'plugins')?.children.find(item =>
        value(text, item, 'artifactId') === 'tomcat7-maven-plugin')
      if (!plugin) continue
      pluginVersion ||= resolvePomPlaceholders(value(text, plugin, 'version'), { properties: props })
      core ||= embedVersion(text, plugin, props)
    }
  }
  if (!core) {
    const file = artifactPath(repository, 'org.apache.tomcat.maven', 'tomcat7-maven-plugin', pluginVersion)
    const plugin = await pomChain(file + '.pom', repository, '')
    const text = plugin[0].text
    core = embedVersion(text, child(pomElements(text), 'project'), Object.assign({}, ...plugin.map(item => item.properties).reverse()))
  }
  if (!/^7\.0\.\d+/.test(core)) throw new Error('未能确认 Tomcat 7 的实际运行版本')
  return artifactPath(repository, 'org.apache.tomcat.embed', 'tomcat-embed-core', core) + '.jar'
}

async function embeddedConfig(run, toolchain, options, env, directory, baseEnv = process.env) {
  const { repository } = await mavenContext(run.cwd, toolchain, options, baseEnv)
  const jar = await tomcatCore(run.cwd, repository, run.selectedProfile)
  const entry = 'org/apache/catalina/startup/catalina.properties'
  await runFile(join(toolchain.javaHome, 'bin', 'jar.exe'), ['xf', jar, entry], {
    cwd: directory, windowsHide: true, env: { ...baseEnv, ...env }, signal: run.controller.signal, timeout: 15000,
  })
  return readFile(join(directory, entry), 'latin1')
}

// CatalinaProperties 会用内置配置覆盖同名 JVM 属性。保留整个原文件，仅追加注解扫描的专用名单。
export async function prepareTomcatConfig(run, toolchain, options, env, baseEnv = process.env) {
  if (options.some(option => option.includes('-Dcatalina.config='))) throw new Error('JVM 已指定自定义 catalina.config')
  const directory = await mkdtemp(join(tmpdir(), 'dsh-f9-tomcat-'))
  run.cleanupTomcatConfig = () => rm(directory, { recursive: true, force: true })
  const source = await readFile(join(run.cwd, 'target/tomcat/conf/catalina.properties'), 'latin1').catch(error => {
    if (error.code !== 'ENOENT') throw error
    return embeddedConfig(run, toolchain, options, env, directory, baseEnv)
  })
  const lines = source.replace(/\\\r?\n[ \t]*/g, '').split(/\r?\n/).map(line => line.trim())
  const inherited = lines.findLast(line => line.startsWith(SKIP_PROPERTY) && /^[\s=:]/.test(line[SKIP_PROPERTY.length]))
    ?.slice(SKIP_PROPERTY.length).replace(/^[\s=:]+/, '').split(',') || []
  const names = [...new Set([...inherited, ...run.skipJars].filter(Boolean))]
  const file = join(directory, 'catalina.properties')
  await writeFile(file, source + '\n' + SKIP_PROPERTY + '=' + names.join(',') + '\n', 'latin1')
  return '-Dcatalina.config=' + pathToFileURL(file).href.replaceAll('&', '%26')
}
