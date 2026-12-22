import { createHash } from 'node:crypto'
import { closeSync, openSync, readSync, statSync, watch } from 'node:fs'
import { lstat, readFile, readdir } from 'node:fs/promises'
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

export function watchJavaChanges(directories, { watchDirectory = watch, onError, moduleNames = new Map() }) {
  const watchers = []
  const roots = []
  const changes = new Map()
  let queued = new Map()
  let timer
  let closed = false

  async function compare(root, path, initial) {
    const absolute = join(root.directory, path)
    let hash
    try {
      hash = createHash('sha256').update(await readFile(absolute)).digest('hex')
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        if (!closed) onError(error, absolute)
        return
      }
    }
    if (closed) return
    if (initial) {
      if (hash) root.baseline.set(path, hash)
    } else if (root.baseline.get(path) === hash) {
      changes.delete(absolute)
    } else {
      changes.set(absolute, { root, path, hash })
    }
  }

  async function collectDirectory(root, path, names) {
    const directory = join(root.directory, path)
    try {
      if (path && !(await lstat(directory)).isDirectory()) return
      const entries = await readdir(directory, { recursive: true, withFileTypes: true })
      for (const entry of entries) {
        if (entry.isFile() && /\.java$/i.test(entry.name)) {
          names.add(relative(root.directory, join(entry.parentPath, entry.name)))
        }
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') {
        if (!closed) onError(error, directory)
        return
      }
    }
    // 包目录移走或通知未提供文件名时，也要检查原先存在、现在已消失的文件。
    const prefix = path ? path + sep : ''
    for (const file of root.baseline.keys()) if (file.startsWith(prefix)) names.add(file)
    for (const entry of changes.values()) {
      if (entry.root === root && entry.path.startsWith(prefix)) names.add(entry.path)
    }
  }

  async function checkFiles(root, paths, initial = false) {
    const names = new Set()
    for (const path of paths || ['']) {
      if (closed) return
      if (/\.java$/i.test(path)) names.add(path)
      else await collectDirectory(root, path, names)
    }
    const files = [...names]
    for (let i = 0; i < files.length && !closed; i += 16) {
      await Promise.all(files.slice(i, i + 16).map(path => compare(root, path, initial)))
    }
  }

  function enqueue(root, path) {
    if (!path) queued.set(root, null)
    else {
      if (!queued.has(root)) queued.set(root, new Set())
      queued.get(root)?.add(path)
    }
  }

  function flush() {
    clearTimeout(timer)
    timer = null
    const batch = queued
    queued = new Map()
    for (const [root, paths] of batch) {
      work = work.then(() => checkFiles(root, paths))
    }
    return work
  }

  for (const directory of new Set(directories.filter(path => path && isAbsolute(path)))) {
    const root = { directory, baseline: new Map() }
    try {
      const watcher = watchDirectory(directory, { recursive: true, persistent: false }, (event, file) => {
        if (closed || (file && event !== 'rename' && !/\.java$/i.test(file))) return
        const path = file ? relative(directory, resolve(directory, file)) : ''
        if (isAbsolute(path) || path === '..' || path.startsWith('..' + sep)) return
        enqueue(root, path)
        // 编辑器一次保存常有多次通知，合并后只读取最终内容。
        timer ??= setTimeout(flush, 100)
      })
      watcher.on('error', error => {
        watcher.close()
        onError(error, directory)
      })
      watchers.push(watcher)
      roots.push(root)
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') onError(error, directory)
    }
  }
  const ready = (async () => {
    for (const root of roots) await checkFiles(root, null, true)
  })()
  let work = ready
  return {
    ready,
    get pending() { return changes.size > 0 },
    get files() {
      const files = []
      for (const { root, path } of changes.values()) {
        if (files.length === MAX_TRACKED_JAVA_FILES) break
        files.push(`${moduleNames.get(root.directory) || basename(root.directory)}/${path.replaceAll('\\', '/')}`)
      }
      return files.sort()
    },
    async snapshot() {
      await flush()
      const files = [...changes.values()]
      return { files, changes: new Set(files.map(({ path }) => path.slice(0, -5).replace(/[\\/]/g, '.'))) }
    },
    async clearCompiled(snapshot) {
      // 只提交编译开始时的内容。期间又保存甚至撤销的文件都要与这份内容比较。
      for (const { root, path, hash } of snapshot.files) {
        if (hash) root.baseline.set(path, hash)
        else root.baseline.delete(path)
        enqueue(root, path)
      }
      await flush()
    },
    close() {
      closed = true
      clearTimeout(timer)
      queued.clear()
      for (const watcher of watchers) watcher.close()
    },
  }
}
