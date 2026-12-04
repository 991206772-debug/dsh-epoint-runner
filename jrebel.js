import { closeSync, openSync, readSync, statSync, watch } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { appendXml, escapeXml, pomElements, withTomcatConfiguration, xmlChild as child } from './maven-xml.js'

function readWindowsArchitecture(file) {
  let descriptor
  try {
    descriptor = openSync(file, 'r')
    const dos = Buffer.alloc(64)
    if (readSync(descriptor, dos, 0, dos.length, 0) !== dos.length || dos.readUInt16LE(0) !== 0x5a4d) return ''
    const peOffset = dos.readUInt32LE(0x3c)
    if (peOffset < dos.length) return ''
    const coff = Buffer.alloc(6)
    if (readSync(descriptor, coff, 0, coff.length, peOffset) !== coff.length || coff.readUInt32LE(0) !== 0x4550) return ''
    return { 0x014c: 'x86', 0x8664: 'x64', 0xaa64: 'arm64' }[coff.readUInt16LE(4)] || ''
  } catch {
    return ''
  } finally {
    if (descriptor !== undefined) closeSync(descriptor)
  }
}

export function javaArchitecture(javaHome) {
  return javaHome ? readWindowsArchitecture(join(javaHome, 'bin', 'java.exe')) : ''
}

const standardLibraries = { x86: 'jrebel32.dll', x64: 'jrebel64.dll' }
const MAX_TRACKED_JAVA_FILES = 256

export function findJrebelDll(directory, architecture) {
  const library = standardLibraries[architecture]
  if (!directory || !library) return ''
  return [join(directory, 'lib', library), join(directory, library)]
    .find(candidate => readWindowsArchitecture(candidate) === architecture) || ''
}

function agentArgument(flag, path) {
  const argument = `${flag}:${path}`
  return /[\s&()^]/.test(path) ? `"${argument}"` : argument
}

export function resolveJrebelJvmOption(jrebelPath, javaHome = '') {
  const path = String(jrebelPath || '').trim()
  if (!path) return ''
  const extension = extname(path).toLowerCase()
  if (extension !== '.dll' && extension !== '.jar') {
    throw new Error('请选择 JRebel 的 DLL 或发行包中的 jrebel.jar')
  }
  if (basename(path).toLowerCase() === 'jrebel.jar' && basename(dirname(path)).toLowerCase() === 'legacy') {
    if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error(`找不到 JRebel Agent ${path}`)
    return agentArgument('-javaagent', path)
  }

  const architecture = javaArchitecture(javaHome)
  if (!architecture) throw new Error('无法识别当前 JDK 的 JVM 架构，请检查 JDK 目录')
  if (extension === '.dll') {
    if (readWindowsArchitecture(path) !== architecture) {
      throw new Error(`JRebel DLL 无法读取或与 JDK 架构 ${architecture} 不匹配（${path}）`)
    }
    return agentArgument('-agentpath', path)
  }

  const dll = findJrebelDll(dirname(path), architecture)
  if (!dll) {
    const expected = standardLibraries[architecture] || `${architecture} DLL`
    throw new Error(`JRebel 缺少与 JDK 架构 ${architecture} 匹配的 ${expected}，请填写对应 DLL 的实际路径`)
  }
  return agentArgument('-agentpath', dll)
}

const escapeXmlPath = path => escapeXml(path.replaceAll('\\', '/'))

export function renderRebelXml(classDirectories) {
  const mappings = classDirectories.map(directory =>
    '    <dir name="' + escapeXmlPath(directory) + '"><include name="**/*.class"/></dir>')
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<application xmlns="http://www.zeroturnaround.com">',
    '  <classpath>',
    ...mappings,
    '  </classpath>',
    '</application>',
    '',
  ].join('\n')
}

export function withTomcatRebelClasspath(source, directory, inherited = false) {
  const project = child(pomElements(source), 'project')
  const builds = [child(project, 'build')]
  for (const profile of child(project, 'profiles')?.children || []) {
    builds.push(child(profile, 'build'))
  }
  const entry = '<additionalClasspathDir>' + escapeXmlPath(directory) + '</additionalClasspathDir>'
  const dirs = '<additionalClasspathDirs combine.children="append">' + entry + '</additionalClasspathDirs>'
  const edits = []
  for (const build of builds) {
    for (const plugins of [child(build, 'plugins'), child(child(build, 'pluginManagement'), 'plugins')]) {
      for (const plugin of plugins?.children || []) {
        const artifact = child(plugin, 'artifactId')
        if (!artifact || source.slice(artifact.openEnd, artifact.close).trim() !== 'tomcat7-maven-plugin') continue
        const configuration = child(plugin, 'configuration')
        const classpath = child(configuration, 'additionalClasspathDirs')
        const parent = classpath || configuration || plugin
        const value = classpath ? entry : configuration ? dirs : '<configuration>' + dirs + '</configuration>'
        edits.push({ parent, value })
      }
    }
  }
  if (!edits.length) {
    if (inherited) return withTomcatConfiguration(source, { additionalClasspathDirs: dirs })
    throw new Error('pom.xml 中未找到 Tomcat 7 Maven 插件')
  }
  let result = source
  for (const { parent, value } of edits.sort((a, b) => b.parent.close - a.parent.close)) {
    result = appendXml(result, parent, value)
  }
  return result
}

export function watchJavaChanges(directories, { watchDirectory = watch, onError }) {
  const watchers = []
  const changes = new Map()
  let revision = 0
  let unknownChange = 0
  for (const directory of new Set(directories.filter(path => path && isAbsolute(path)))) {
    try {
      const watcher = watchDirectory(directory, { recursive: true, persistent: false }, (_event, file) => {
        if (!file) {
          unknownChange = ++revision
          return
        }
        if (!/\.java$/i.test(file)) return
        const path = relative(directory, resolve(directory, file))
        if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) return
        const binaryName = path.slice(0, -5).replace(/[\\/]/g, '.')
        if (changes.has(binaryName) || changes.size < MAX_TRACKED_JAVA_FILES) {
          changes.set(binaryName, ++revision)
        } else {
          unknownChange = ++revision
        }
      })
      watcher.on('error', error => {
        watcher.close()
        onError(error, directory)
      })
      watchers.push(watcher)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') onError(error, directory)
    }
  }
  return {
    get pending() { return changes.size > 0 || unknownChange !== 0 },
    snapshot() { return { changes: new Map(changes), unknownChange } },
    clearCompiled(snapshot) {
      for (const [name, version] of snapshot.changes) {
        if (changes.get(name) === version) changes.delete(name)
      }
      if (unknownChange === snapshot.unknownChange) unknownChange = 0
    },
    close() {
      for (const watcher of watchers) watcher.close()
    },
  }
}
