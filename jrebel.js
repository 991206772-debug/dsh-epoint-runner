import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { basename, dirname, extname, join } from 'node:path'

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
