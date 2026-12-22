import { access, mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { createConnection, isIPv6 } from 'node:net'
import { dirname, isAbsolute, join, relative, sep } from 'node:path'
import { escapeXml, withPomProperties, withTomcatConfiguration } from './maven-xml.js'

export const MAX_CONFIG_BYTES = 512 * 1024

export const CONFIG_FILES = [
  { id: 'jdbc.properties', label: '数据库配置', relativePath: 'src/main/resources/jdbc.properties', sensitive: true },
  { id: 'application.properties', label: '应用与服务', relativePath: 'src/main/resources/application.properties', sensitive: false },
  { id: 'epointframe.properties', label: '框架配置', relativePath: 'src/main/resources/epointframe.properties', sensitive: false },
  { id: 'gradle.properties', label: 'Gradle 复合构建', relativePath: 'gradle.properties', sensitive: false },
  { id: 'rabbitmq.properties', label: 'RabbitMQ', relativePath: 'src/main/resources/rabbitmq.properties', sensitive: true },
  { id: 'EpointSSOClient.properties', label: 'SSO 认证', relativePath: 'src/main/resources/EpointSSOClient.properties', sensitive: true },
]

export const F9_CONFIG_FILES = [
  { id: 'jdbc.properties', label: '数据库配置', relativePath: 'src/main/resources/jdbc.properties', sensitive: true },
  { id: 'epointframe.properties', label: '框架配置', relativePath: 'src/main/resources/epointframe.properties', sensitive: false },
  { id: 'pom.xml', label: 'Maven / Tomcat 配置', relativePath: 'pom.xml', sensitive: false },
  { id: 'application.properties', label: '应用配置', relativePath: 'src/main/resources/application.properties', sensitive: false },
  { id: 'application-micro.properties', label: '微服务配置', relativePath: 'src/main/resources/application-micro.properties', sensitive: false },
  { id: 'rabbitmq.properties', label: 'RabbitMQ', relativePath: 'src/main/resources/rabbitmq.properties', sensitive: true },
  { id: 'EpointSSOClient.properties', label: 'SSO 认证', relativePath: 'src/main/resources/EpointSSOClient.properties', sensitive: true },
]

export const FRONTEND_CONFIG_FILES = [
  { id: 'vite.config.js', label: 'Vite 配置 (JS)', relativePath: 'vite.config.js', sensitive: false },
  { id: 'vite.config.ts', label: 'Vite 配置 (TS)', relativePath: 'vite.config.ts', sensitive: false },
  { id: 'vue.config.js', label: 'Vue CLI 配置', relativePath: 'vue.config.js', sensitive: false },
  { id: 'src/config.js', label: '前端入口配置', relativePath: 'src/config.js', sensitive: false },
  { id: 'package.json', label: '包与脚本配置', relativePath: 'package.json', sensitive: false },
]

const CONFIG_FILE_MAP = new Map(CONFIG_FILES.map(item => [item.id, item]))
const F9_CONFIG_FILE_MAP = new Map(F9_CONFIG_FILES.map(item => [item.id, item]))
const FRONTEND_CONFIG_FILE_MAP = new Map(FRONTEND_CONFIG_FILES.map(item => [item.id, item]))

export function getConfigFilesForFramework(framework = 'f10') {
  if (framework === 'frontend') return FRONTEND_CONFIG_FILES
  return framework === 'f9' ? F9_CONFIG_FILES : CONFIG_FILES
}

const DB_TYPE_LABELS = {
  mysql: 'MySQL',
  oracle: 'Oracle',
  sqlserver: 'SQLServer',
  dm: '达梦 DM',
  postgresql: 'PostgreSQL',
  opengauss: 'openGauss',
  zenith: 'GaussDB',
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function readTextOptional(filePath) {
  return readFile(filePath, 'utf8').catch(error => {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return ''
    throw error
  })
}

async function fileExists(filePath) {
  try {
    await access(filePath)
    return true
  } catch {
    return false
  }
}

export async function resolveConfigFilePath(projectDir, fileId, framework = 'f10') {
  const fileMap = framework === 'frontend'
    ? FRONTEND_CONFIG_FILE_MAP
    : (framework === 'f9' ? F9_CONFIG_FILE_MAP : CONFIG_FILE_MAP)
  const entry = fileMap.get(fileId)
  if (!entry) throw new Error('不支持编辑该配置文件')
  if (!projectDir || !isAbsolute(projectDir)) throw new Error('无效的工程目录')

  const realRoot = await realpath(projectDir)
  const fullPath = join(realRoot, entry.relativePath)
  const rel = relative(realRoot, fullPath)
  if (!rel || rel.startsWith('..' + sep) || rel === '..' || isAbsolute(rel)) {
    throw new Error('配置文件路径超出工程目录范围')
  }

  // 若目标文件或父目录存在，做 realpath 校验防止符号链接逃逸
  if (await fileExists(fullPath)) {
    const realTarget = await realpath(fullPath)
    const realRel = relative(realRoot, realTarget)
    if (!realRel || realRel.startsWith('..' + sep) || realRel === '..' || isAbsolute(realRel)) {
      throw new Error('配置文件符号链接超出工程目录范围')
    }
  } else {
    let probe = dirname(fullPath)
    while (probe && probe !== realRoot && probe.startsWith(realRoot)) {
      if (await fileExists(probe)) {
        const realParent = await realpath(probe)
        const parentRel = relative(realRoot, realParent)
        if (parentRel.startsWith('..' + sep) || parentRel === '..' || isAbsolute(parentRel)) {
          throw new Error('配置目录符号链接超出工程目录范围')
        }
        break
      }
      const next = dirname(probe)
      if (next === probe) break
      probe = next
    }
  }

  return { entry, fullPath, realRoot }
}

export function parseProperties(text) {
  const result = {}
  if (!text) return result
  const lines = String(text).split(/\r?\n/)
  for (const rawLine of lines) {
    const trimmed = rawLine.trimStart()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
    const match = trimmed.match(/^([^\s:=]+)\s*[:=]\s*(.*)$/)
    if (!match) continue
    result[match[1]] = match[2].trimEnd()
  }
  return result
}

export function updatePropertiesText(text, updates) {
  const source = typeof text === 'string' ? text : ''
  const eol = source.includes('\r\n') ? '\r\n' : '\n'
  const endsWithNewline = /\r?\n$/.test(source)
  const lines = source.length ? source.split(/\r?\n/) : []
  if (endsWithNewline && lines.length && lines.at(-1) === '') lines.pop()

  const entries = updates instanceof Map ? [...updates.entries()] : Object.entries(updates || {})
  for (const [key, rawValue] of entries) {
    if (typeof key !== 'string' || !key || /[\r\n\s:=]/.test(key)) {
      throw new Error('无效的配置键名：' + String(key))
    }
    if (typeof rawValue !== 'string' || /[\r\n]/.test(rawValue)) {
      throw new Error(`配置项 ${key} 的值不能包含换行符`)
    }
    const keyPattern = new RegExp(`^(\\s*)${escapeRegExp(key)}\\s*[:=]`)
    let targetIndex = -1
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trimStart()
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('!')) continue
      if (keyPattern.test(lines[i])) {
        targetIndex = i
        break
      }
    }
    if (targetIndex >= 0) {
      const indent = lines[targetIndex].match(/^(\s*)/)?.[1] ?? ''
      lines[targetIndex] = `${indent}${key}=${rawValue}`
    } else {
      lines.push(`${key}=${rawValue}`)
    }
  }

  const joined = lines.join(eol)
  if (!joined) return ''
  return endsWithNewline || !source ? joined + eol : joined
}

function cleanHost(host) {
  if (!host) return null
  const stripped = host.trim().replace(/^\[(.*)\]$/, '$1')
  return stripped || null
}

function parsePort(raw, fallback) {
  if (!raw) return fallback
  const num = Number(raw)
  return Number.isInteger(num) && num >= 1 && num <= 65535 ? num : fallback
}

export function parseJdbcUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null
  const trimmed = rawUrl.trim()
  if (!trimmed) return null

  // MySQL IPv6: jdbc:mysql://address=(protocol=tcp)(host=::1)(port=3306)/db
  const mysqlIpv6 = trimmed.match(/^jdbc:mysql:\/\/address=((?:\([^)]*\))+)(?:\/([^?;]+))?/i)
  if (mysqlIpv6) {
    const pairs = mysqlIpv6[1]
    const host = cleanHost(pairs.match(/\(host=([^)]+)\)/i)?.[1])
    const port = parsePort(pairs.match(/\(port=(\d+)\)/i)?.[1], 3306)
    const database = mysqlIpv6[2]?.trim() || null
    return { type: 'mysql', host, port, database }
  }

  // MySQL 标准: jdbc:mysql://host[:port]/db
  const mysqlStd = trimmed.match(/^jdbc:mysql:\/\/(\[[^\]]+\]|[^/:;?]+)(?::(\d+))?(?:\/([^?;]+))?/i)
  if (mysqlStd) {
    return {
      type: 'mysql',
      host: cleanHost(mysqlStd[1]),
      port: parsePort(mysqlStd[2], 3306),
      database: mysqlStd[3]?.trim() || null,
    }
  }

  // Oracle 描述符: jdbc:oracle:thin:@(DESCRIPTION=...(HOST=...)(PORT=...)...(SERVICE_NAME=...))
  if (/^jdbc:oracle:/i.test(trimmed)) {
    const descHost = trimmed.match(/\(HOST\s*=\s*([^)]+)\)/i)?.[1]
    if (descHost) {
      const descPort = trimmed.match(/\(PORT\s*=\s*(\d+)\)/i)?.[1]
      const service = trimmed.match(/\((?:SERVICE_NAME|SID)\s*=\s*([^)]+)\)/i)?.[1]?.trim() || null
      return {
        type: 'oracle',
        host: cleanHost(descHost),
        port: parsePort(descPort, 1521),
        database: service,
      }
    }
    // Oracle Easy Connect / SID: jdbc:oracle:thin:@//host[:port]/service or @host[:port]:sid
    const ora = trimmed.match(/^jdbc:oracle:[^:]+:@(?:\/\/)?(\[[^\]]+\]|[^/:;]+)(?::(\d+))?(?:[/:]([^?;]+))?/i)
    if (ora) {
      return {
        type: 'oracle',
        host: cleanHost(ora[1]),
        port: parsePort(ora[2], 1521),
        database: ora[3]?.trim() || null,
      }
    }
  }

  // SQLServer: jdbc:sqlserver://host[:port]...;databaseName=db 或 serverName=...;portNumber=...;databaseName=...
  if (/^jdbc:sqlserver:/i.test(trimmed)) {
    const dbName = trimmed.match(/;databaseName=([^;]+)/i)?.[1]?.trim() || null
    const serverName = trimmed.match(/;serverName=([^;\\]+)/i)?.[1]
    const portNumber = trimmed.match(/;portNumber=(\d+)/i)?.[1]
    if (serverName) {
      return {
        type: 'sqlserver',
        host: cleanHost(serverName),
        port: parsePort(portNumber, 1433),
        database: dbName,
      }
    }
    const ss = trimmed.match(/^jdbc:sqlserver:\/\/(\[[^\]]+\]|[^/:;\\]+)(?:\\[^:;]+)?(?::(\d+))?/i)
    if (ss) {
      return {
        type: 'sqlserver',
        host: cleanHost(ss[1]),
        port: parsePort(ss[2] || portNumber, 1433),
        database: dbName,
      }
    }
  }

  // DM / PostgreSQL / openGauss / Zenith
  const generic = trimmed.match(/^jdbc:(dm|postgresql|opengauss|zenith):\/\/(\[[^\]]+\]|[^/:;?]+)(?::(\d+))?(?:\/([^?;]+))?/i)
  if (generic) {
    const type = generic[1].toLowerCase()
    const defaults = { dm: 5236, postgresql: 5432, opengauss: 5432, zenith: 1888 }
    return {
      type,
      host: cleanHost(generic[2]),
      port: parsePort(generic[3], defaults[type]),
      database: generic[4]?.trim() || null,
    }
  }

  return { type: 'custom', host: null, port: null, database: null }
}

function hostPort(value) {
  const match = typeof value === 'string' && value.match(/^(\[[\da-f:%.]+\]|[\w-]+(?:\.[\w-]+)*)(?::(\d{1,5}))?$/i)
  if (!match || (match[1].startsWith('[') && !isIPv6(cleanHost(match[1]))) || (match[2] && !parsePort(match[2], null))) {
    throw new Error('数据库地址须为主机名或主机名:端口，端口范围为 1-65535')
  }
  return { host: match[1], port: match[2] }
}

export function replaceJdbcUrlHostPort(rawUrl, fromHostPort, toHostPort) {
  const from = hostPort(fromHostPort)
  const to = hostPort(toHostPort)
  const parsed = parseJdbcUrl(rawUrl)
  if (!parsed?.host || cleanHost(from.host).toLowerCase() !== parsed.host.toLowerCase()
    || (from.port && Number(from.port) !== parsed.port)) return rawUrl

  // 描述符只改地址字段，避免替换服务名、库名或查询参数中相同的文本。
  const descriptor = /^\s*jdbc:(?:oracle:[^:]+:@\(|mysql:\/\/address=\()/i.test(rawUrl)
  if (descriptor) {
    return rawUrl.replace(/\(host\s*=\s*([^\s)]+)\s*\)(?:\s*\(port\s*=\s*(\d+)\s*\))?/i, (part, host, port) => {
      const next = part.replace(/(\(host\s*=\s*)[^\s)]+/i, (_, key) => key + cleanHost(to.host))
      if (!to.port) return next
      return port ? next.replace(/(\(port\s*=\s*)\d+/i, '$1' + to.port) : next + '(PORT=' + to.port + ')'
    })
  }
  const sql = parsed.type === 'sqlserver'
  const propertyPort = sql && /;portNumber=\d+(?=;|$)/i.test(rawUrl)
  if (sql && /;serverName=/i.test(rawUrl)) {
    const next = rawUrl.replace(/(;serverName=)[^;\\]+/i, '$1' + to.host)
    if (!to.port) return next
    return propertyPort ? next.replace(/(;portNumber=)\d+/i, '$1' + to.port) : next + ';portNumber=' + to.port
  }
  const address = /^(\s*jdbc:(?:oracle:[^:]+:@(?:\/\/)?|[\w]+:\/\/))(\[[^\]]+\]|[^/:;?\\,]+)(\\[^:;?]+)?(?::(\d+))?(?=[/:;?]|$)/i
  return rawUrl.replace(address, (part, prefix, host, instance, port) => {
    const nextPort = to.port || port
    return prefix + to.host + (instance || '') + (nextPort && (!propertyPort || port) ? ':' + nextPort : '')
  }).replace(/(;portNumber=)\d+/i, (part, key) => propertyPort && to.port ? key + to.port : part)
}

export function summarizeJdbcUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null
  const parsed = parseJdbcUrl(rawUrl)
  if (!parsed) return null
  if (!parsed.host || !parsed.port) {
    return { type: parsed.type || 'custom', host: null, port: null, database: parsed.database || null, label: '已配置 JDBC' }
  }
  const typeLabel = DB_TYPE_LABELS[parsed.type] || parsed.type.toUpperCase()
  const hostText = parsed.host.includes(':') ? `[${parsed.host}]` : parsed.host
  const dbPart = parsed.database ? '/' + parsed.database : ''
  return {
    type: parsed.type,
    host: parsed.host,
    port: parsed.port,
    database: parsed.database,
    label: `${typeLabel} · ${hostText}:${parsed.port}${dbPart}`,
  }
}

export function testJdbcConnection(rawUrl, timeoutMs = 3000) {
  const parsed = parseJdbcUrl(rawUrl)
  if (!parsed || !parsed.host || !parsed.port) {
    return Promise.resolve({
      ok: false,
      type: parsed?.type ?? null,
      host: parsed?.host ?? null,
      port: parsed?.port ?? null,
      database: parsed?.database ?? null,
      latencyMs: null,
      message: '无法从 JDBC URL 解析主机和端口',
    })
  }

  const startedAt = Date.now()
  return new Promise(resolve => {
    let settled = false
    const socket = createConnection({ host: parsed.host, port: parsed.port, timeout: timeoutMs })
    const finish = (ok, message) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve({
        ok,
        type: parsed.type,
        host: parsed.host,
        port: parsed.port,
        database: parsed.database,
        latencyMs: ok ? Date.now() - startedAt : null,
        message,
      })
    }

    socket.once('connect', () => finish(true, `TCP 连接成功（${parsed.host}:${parsed.port}）`))
    socket.once('timeout', () => finish(false, `连接超时（>${timeoutMs}ms）：${parsed.host}:${parsed.port}`))
    socket.once('error', error => finish(false, `连接失败（${parsed.host}:${parsed.port}）：${error.message}`))
  })
}

export async function readViteBackendUrl(frontendDir) {
  if (!frontendDir) return null
  for (const fileName of ['vite.config.js', 'vite.config.ts']) {
    const content = await readTextOptional(join(frontendDir, fileName))
    if (!content) continue
    const match = content.match(/\b(?:const|let|var)\s+BACKEND_SERVER_URL\s*=\s*(['"])([^'"]+)\1/)
    if (match) return match[2].trim()
    const proxyMatch = content.match(/\bproxy\s*:\s*\{[\s\S]*?\btarget\s*:\s*(['"])(https?:\/\/[^'"]+)\1/)
    if (proxyMatch) return proxyMatch[2].trim()
  }
  return null
}

async function hasViteBackendUrlVar(frontendDir) {
  if (!frontendDir) return false
  for (const fileName of ['vite.config.js', 'vite.config.ts']) {
    const content = await readTextOptional(join(frontendDir, fileName))
    if (/\b(?:const|let|var)\s+BACKEND_SERVER_URL\s*=/.test(content)) return true
  }
  return false
}

export async function syncViteBackendUrl(frontendDir, newBackendUrl, writtenFiles, root = frontendDir) {
  if (!frontendDir) throw new Error('未找到前端目录')
  if (typeof newBackendUrl !== 'string' || !/^https?:\/\/[a-zA-Z0-9._:-]+$/.test(newBackendUrl)) {
    throw new Error('后端代理地址格式无效')
  }
  const pattern = /(\b(?:const|let|var)\s+BACKEND_SERVER_URL\s*=\s*)(['"])([^'"]+)\2/
  let foundAnyFile = false
  for (const fileName of ['vite.config.js', 'vite.config.ts']) {
    const vitePath = join(frontendDir, fileName)
    const content = await readTextOptional(vitePath)
    if (!content) continue
    foundAnyFile = true
    if (pattern.test(content)) {
      const updated = content.replace(pattern, `$1$2${newBackendUrl}$2`)
      if (updated !== content) {
        const { fullPath } = await resolveConfigFilePath(frontendDir, fileName, 'frontend')
        await writeFile(fullPath, updated, 'utf8')
        writtenFiles?.push(relative(root, vitePath).replaceAll('\\', '/'))
      }
      return newBackendUrl
    }
  }
  if (!foundAnyFile) throw new Error('未找到 vite.config.js 或 vite.config.ts')
  throw new Error('vite.config.js / vite.config.ts 中未找到 BACKEND_SERVER_URL 定义')
}

function updateTomcatPluginSection(pluginBlock, { port, contextPath }) {
  let portReplaced = false
  let pathReplaced = false
  const outerSegs = pluginBlock.split(/(<!--[\s\S]*?-->|<configuration>[\s\S]*?<\/configuration>)/g)
  for (let o = 1; o < outerSegs.length; o += 2) {
    const cfg = outerSegs[o]
    if (!cfg.startsWith('<configuration>')) continue
    outerSegs[o] = cfg.replace(/^(<configuration>)([\s\S]*)(<\/configuration>)$/, (_full, open, inner, close) => {
      const segs = inner.split(/(<!--[\s\S]*?-->|<systemProperties>[\s\S]*?<\/systemProperties>|<dependencies>[\s\S]*?<\/dependencies>)/g)
      for (let i = 0; i < segs.length; i += 2) {
        if (port) {
          segs[i] = segs[i].replace(/(<port>)\s*\d+\s*(<\/port>)/, (_, a, b) => {
            portReplaced = true
            return `${a}${port}${b}`
          })
          if (portReplaced) {
            segs[i] = segs[i].replace(/(<url>\s*https?:\/\/localhost:)\d+(\/?\s*<\/url>)/i, `$1${port}$2`)
          }
        }
        if (contextPath) {
          segs[i] = segs[i].replace(/(<path>)([^<]*)(<\/path>)/, (full, a, oldVal, b) => {
            if (oldVal.trim() === '${maven.tomcat.path}') return full
            pathReplaced = true
            return `${a}${contextPath}${b}`
          })
        }
      }
      return open + segs.join('') + close
    })
    break
  }
  return { updated: outerSegs.join(''), portReplaced, pathReplaced }
}

function replaceTopLevelPomProperty(pomText, propName, propValue) {
  let replaced = false
  const propPattern = new RegExp(`(<${escapeRegExp(propName)}>)([^<]*)(</${escapeRegExp(propName)}>)`)
  const segs = pomText.split(/(<!--[\s\S]*?-->|<profiles>[\s\S]*?<\/profiles>|<build>[\s\S]*?<\/build>)/g)
  for (let i = 0; i < segs.length; i += 2) {
    if (propPattern.test(segs[i])) {
      segs[i] = segs[i].replace(propPattern, `$1${propValue}$3`)
      replaced = true
      break
    }
  }
  if (replaced) return segs.join('')

  const eol = pomText.includes('\r\n') ? '\r\n' : '\n'
  for (let i = 0; i < segs.length; i += 2) {
    const closeMatch = segs[i].match(/^([ \t]*)<\/properties>/m)
    if (closeMatch) {
      const indent = closeMatch[1] + '\t'
      segs[i] = segs[i].replace(/^([ \t]*)<\/properties>/m, `${indent}<${propName}>${propValue}</${propName}>${eol}$1</properties>`)
      replaced = true
      break
    }
  }
  if (!replaced) {
    throw new Error(`pom.xml 中未找到 <properties> 或 ${propName} 配置`)
  }
  return segs.join('')
}

export function updatePomTomcatConfig(pomText, { port = '', contextPath = '' } = {}) {
  let text = typeof pomText === 'string' ? pomText : ''
  if (!text.trim()) throw new Error('未找到 pom.xml')

  let needPortProp = Boolean(port)
  let needPathProp = Boolean(contextPath)

  const segments = text.split(/(<!--[\s\S]*?-->|<plugin>[\s\S]*?<\/plugin>)/g)
  for (let i = 1; i < segments.length; i += 2) {
    const seg = segments[i]
    if (!seg.startsWith('<plugin>')) continue
    const cleanPlugin = seg.replace(/<!--[\s\S]*?-->/g, '')
    if (!/<artifactId>\s*tomcat7-maven-plugin\s*<\/artifactId>/.test(cleanPlugin)) continue
    const res = updateTomcatPluginSection(seg, {
      port: needPortProp ? port : '',
      contextPath: needPathProp ? contextPath : '',
    })
    if (res.portReplaced) needPortProp = false
    if (res.pathReplaced) needPathProp = false
    segments[i] = res.updated
  }
  text = segments.join('')

  if (needPortProp && port) {
    text = replaceTopLevelPomProperty(text, 'maven.tomcat.port', port)
  }
  if (needPathProp && contextPath) {
    text = replaceTopLevelPomProperty(text, 'maven.tomcat.path', contextPath)
  }
  return text
}

function updateInheritedTomcatConfig(pom, maven, port, contextPath) {
  const properties = {}
  const fields = {}
  for (const [name, value, property] of [
    ['port', port, maven.tomcatPortProperty],
    ['path', contextPath, maven.tomcatPathProperty],
  ]) {
    if (!value) continue
    if (property) properties[property] = value
    else fields[name] = '<' + name + '>' + escapeXml(value) + '</' + name + '>'
  }
  if (Object.keys(properties).length) pom = withPomProperties(pom, properties)
  return Object.keys(fields).length ? withTomcatConfiguration(pom, fields) : pom
}

function updateBuildPackageProfile(buildText, profile) {
  const pattern = /^(\s*packageProfile\.set\s*\(\s*)"([a-z0-9-]+)"(\s*\))/m
  if (!pattern.test(buildText)) {
    throw new Error('build.gradle.kts 中未找到 packageProfile.set(...) 配置')
  }
  return buildText.replace(pattern, `$1"${profile}"$3`)
}

export async function readStructuredConfig(project) {
  const framework = project.framework === 'frontend' ? 'frontend' : (project.framework === 'f9' ? 'f9' : 'f10')
  const fileList = getConfigFilesForFramework(framework)

  if (framework === 'frontend') {
    const [backendServerUrl, hasVar, ...existenceFlags] = await Promise.all([
      readViteBackendUrl(project.directory),
      hasViteBackendUrlVar(project.directory),
      ...fileList.map(item => fileExists(join(project.directory, item.relativePath))),
    ])
    const files = fileList.map((item, index) => ({
      ...item,
      exists: Boolean(existenceFlags[index]),
    }))
    return {
      framework: 'frontend',
      frontend: {
        directory: project.directory,
        port: project.port === undefined ? 5173 : project.port,
        portSource: project.portSource || 'default',
        ...(project.portDiagnostic ? { portDiagnostic: project.portDiagnostic } : {}),
        basePath: project.basePath || '/',
        backendServerUrl: backendServerUrl ?? (project.web?.backendServerUrl || ''),
        hasBackendUrlVar: Boolean(hasVar),
        packageManager: project.web?.packageManager || 'pnpm',
        bundler: project.web?.bundler || 'vite',
        devScript: project.web?.devScript || 'dev',
        installDirectory: project.web?.installDirectory || project.directory,
        viteConfigFile: project.web?.viteConfigFile || null,
      },
      files,
    }
  }

  const [jdbcText, appText, frameText, gradleText, ...existenceFlags] = await Promise.all([
    readTextOptional(join(project.directory, 'src/main/resources/jdbc.properties')),
    readTextOptional(join(project.directory, 'src/main/resources/application.properties')),
    readTextOptional(join(project.directory, 'src/main/resources/epointframe.properties')),
    framework === 'f10' ? readTextOptional(join(project.directory, 'gradle.properties')) : Promise.resolve(''),
    ...fileList.map(item => fileExists(join(project.directory, item.relativePath))),
  ])

  const jdbcProps = parseProperties(jdbcText)
  const appProps = parseProperties(appText)
  const frameProps = parseProperties(frameText)
  const backendServerUrl = project.frontend ? await readViteBackendUrl(project.frontend.directory) : null
  const files = fileList.map((item, index) => ({
    ...item,
    exists: Boolean(existenceFlags[index]),
  }))

  if (framework === 'f9') {
    const cleanCtx = (project.contextPath || '/').replace(/\/+$/, '') || '/'
    return {
      framework: 'f9',
      jdbc: {
        url: jdbcProps.url ?? '',
        username: jdbcProps.username ?? '',
        password: jdbcProps.password ?? '',
        initialSize: jdbcProps.initialSize ?? '',
        minIdle: jdbcProps.minIdle ?? '',
        maxActive: jdbcProps.maxActive ?? '',
      },
      application: {
        port: project.port ? String(project.port) : '',
        contextPath: cleanCtx,
        name: appProps['application.name'] ?? appProps['spring.application.name'] ?? '',
        scanPackages: appProps['spring.component-scan.base-packages'] ?? '',
        traceEnabled: appProps['epoint.zipkin.brave.trace.enabled'] ?? '',
      },
      frame: {
        redisSetting: frameProps.redisSetting ?? '',
        epointStartInit: frameProps.epointStartInit ?? '',
        workflowCacheEnable: frameProps.Workflow_Cache_Enable ?? '',
        enableSoaFlag: frameProps.enableSoaFlag ?? '',
        soaAddress: frameProps.SOAAddress ?? '',
      },
      gradle: null,
      maven: {
        defaultProfile: project.defaultProfile ?? '',
        profiles: project.profiles || [],
        hasApplicationProps: Boolean(project.maven?.hasApplicationProps),
        hasApplicationMicroProps: Boolean(project.maven?.hasApplicationMicroProps),
        hasRebelXml: Boolean(project.maven?.hasRebelXml),
        tomcatPortSource: project.maven?.tomcatPortSource || 'default',
        tomcatPathSource: project.maven?.tomcatPathSource || 'default',
        relatedModules: project.maven?.relatedModules || [],
        parentAggregator: project.maven?.parentAggregator || null,
        toolchain: project.maven?.toolchain || null,
      },
      frontend: project.frontend ? {
        directory: project.frontend.directory,
        port: project.frontend.port,
        ...(project.frontend.portDiagnostic ? { portDiagnostic: project.frontend.portDiagnostic } : {}),
        basePath: project.frontend.basePath,
        backendServerUrl: backendServerUrl ?? '',
      } : null,
      files,
    }
  }

  const gradleProps = parseProperties(gradleText)

  return {
    framework: 'f10',
    jdbc: {
      url: jdbcProps.url ?? '',
      username: jdbcProps.username ?? '',
      password: jdbcProps.password ?? '',
      initialSize: jdbcProps.initialSize ?? '',
      minIdle: jdbcProps.minIdle ?? '',
      maxActive: jdbcProps.maxActive ?? '',
    },
    application: {
      port: appProps['server.port'] ?? '',
      contextPath: appProps['server.servlet.context-path'] ?? '',
      name: appProps['spring.application.name'] ?? '',
      nacosEnabled: appProps['spring.cloud.nacos.discovery.enabled'] ?? '',
      nacosServer: appProps['nacos.config.server'] ?? '',
      nacosNamespace: appProps['nacos.config.namespace'] ?? '',
      nacosGroup: appProps['nacos.config.group'] ?? '',
    },
    frame: {
      redisSetting: frameProps.redisSetting ?? '',
      epointStartInit: frameProps.epointStartInit ?? '',
      workflowCacheEnable: frameProps.Workflow_Cache_Enable ?? '',
      hotloadDevClassfile: frameProps['hotload.dev.classfile.enabled'] ?? '',
      jarHotloadEnabled: frameProps['jarhotload.watch.enabled'] ?? '',
      jarHotloadWatchPath: frameProps['jarhotload.watch.path'] || frameProps['hotload.watch.path'] || '',
      enableSoaFlag: frameProps.enableSoaFlag ?? '',
      soaAddress: frameProps.SOAAddress ?? '',
    },
    gradle: {
      defaultProfile: project.defaultProfile ?? '',
      includeBuilds: gradleProps.includeBuilds ?? '',
    },
    frontend: project.frontend ? {
      directory: project.frontend.directory,
      port: project.frontend.port,
      basePath: project.frontend.basePath,
      backendServerUrl: backendServerUrl ?? '',
    } : null,
    files,
  }
}

function validateNonNegIntString(value, fieldLabel) {
  if (typeof value !== 'string') throw new Error(`${fieldLabel} 必须是字符串`)
  if (value !== '' && !/^\d+$/.test(value)) throw new Error(`${fieldLabel} 必须是非负整数`)
}

function validateSingleLine(value, fieldLabel) {
  if (typeof value !== 'string') throw new Error(`${fieldLabel} 必须是字符串`)
  if (/[\r\n]/.test(value)) throw new Error(`${fieldLabel} 不能包含换行符`)
}

function validatePortValue(rawPort) {
  const portNum = Number(rawPort)
  if (!/^\d+$/.test(rawPort) || portNum < 1 || portNum > 65535) {
    throw new Error('应用端口必须是 1-65535 之间的整数')
  }
}

function validateContextPathValue(rawPath) {
  if (!rawPath.startsWith('/') || rawPath.includes('//') || /\s/.test(rawPath) || rawPath.split('/').some(part => part === '..' || part === '.')) {
    throw new Error('访问路径（context-path）格式无效，必须以 / 开头且不含 .. 或空格')
  }
}

export async function saveStructuredConfig(project, payload = {}) {
  const framework = project.framework === 'frontend' ? 'frontend' : (project.framework === 'f9' ? 'f9' : 'f10')
  const writtenFiles = []
  if (framework === 'frontend') {
    if (payload.frontend && typeof payload.frontend.backendServerUrl === 'string') {
      const nextUrl = payload.frontend.backendServerUrl.trim()
      if (nextUrl && nextUrl !== (project.web?.backendServerUrl || '')) {
        await syncViteBackendUrl(project.directory, nextUrl, writtenFiles)
      }
    }
    return { writtenFiles }
  }

  const writes = []
  async function queueProperties(file, updates) {
    if (!Object.keys(updates).length) return
    const { entry, fullPath } = await resolveConfigFilePath(project.directory, file, framework)
    const current = await readTextOptional(fullPath)
    const existing = parseProperties(current)
    if (framework === 'f9' && file === 'application.properties') {
      existing['application.name'] ??= existing['spring.application.name']
    }
    if (framework === 'f10' && file === 'epointframe.properties') {
      existing['jarhotload.watch.path'] ||= existing['hotload.watch.path']
    }
    const changed = Object.entries(updates).filter(([key, value]) => (existing[key] ?? '') !== value)
    if (!changed.length) return
    const content = updatePropertiesText(current, new Map(changed))
    if (content !== current) writes.push({ fullPath, file: entry.relativePath, content })
  }

  if (payload.jdbc && typeof payload.jdbc === 'object') {
    const jdbcUpdates = {}
    if ('url' in payload.jdbc) {
      validateSingleLine(payload.jdbc.url, 'JDBC URL')
      jdbcUpdates.url = payload.jdbc.url.trim()
    }
    if ('username' in payload.jdbc) {
      validateSingleLine(payload.jdbc.username, '数据库用户名')
      jdbcUpdates.username = payload.jdbc.username
    }
    if ('password' in payload.jdbc) {
      validateSingleLine(payload.jdbc.password, '数据库密码')
      jdbcUpdates.password = payload.jdbc.password
    }
    for (const [field, label] of [['initialSize', 'initialSize'], ['minIdle', 'minIdle'], ['maxActive', 'maxActive']]) {
      if (field in payload.jdbc) {
        const value = String(payload.jdbc[field]).trim()
        validateNonNegIntString(value, label)
        jdbcUpdates[field] = value
      }
    }
    await queueProperties('jdbc.properties', jdbcUpdates)
  }

  let effectivePort = project.port ? String(project.port) : ''
  if (payload.application && typeof payload.application === 'object') {
    if (framework === 'f9') {
      let nextPomPort = ''
      let nextPomPath = ''
      if ('port' in payload.application) {
        const rawPort = String(payload.application.port).trim()
        if (rawPort !== '') {
          validatePortValue(rawPort)
          effectivePort = rawPort
          if (rawPort !== String(project.port || '')) nextPomPort = rawPort
        }
      }
      if ('contextPath' in payload.application) {
        const rawPath = String(payload.application.contextPath).trim()
        if (rawPath !== '') {
          validateContextPathValue(rawPath)
          const currentPath = (project.contextPath || '/').replace(/\/+$/, '') || '/'
          const normalized = rawPath.length > 1 ? rawPath.replace(/\/+$/, '') : rawPath
          if (normalized !== currentPath) nextPomPath = normalized
        }
      }
      if (nextPomPort || nextPomPath) {
        const { fullPath } = await resolveConfigFilePath(project.directory, 'pom.xml', 'f9')
        const pomText = await readTextOptional(fullPath)
        const updatedPom = project.maven?.tomcat7Inherited
          ? updateInheritedTomcatConfig(pomText, project.maven, nextPomPort, nextPomPath)
          : updatePomTomcatConfig(pomText, { port: nextPomPort, contextPath: nextPomPath })
        if (updatedPom !== pomText) writes.push({ fullPath, file: 'pom.xml', content: updatedPom })
      }

      const appUpdates = {}
      const f9AppMap = [
        ['name', 'application.name', '应用名称'],
        ['scanPackages', 'spring.component-scan.base-packages', '自动扫描包'],
        ['traceEnabled', 'epoint.zipkin.brave.trace.enabled', '链路追踪开关'],
      ]
      for (const [key, propKey, label] of f9AppMap) {
        if (key in payload.application) {
          const value = String(payload.application[key]).trim()
          validateSingleLine(value, label)
          if (project.maven?.hasApplicationProps || value !== '') {
            appUpdates[propKey] = value
          }
        }
      }
      await queueProperties('application.properties', appUpdates)
    } else {
      const appUpdates = {}
      if ('port' in payload.application) {
        const rawPort = String(payload.application.port).trim()
        if (rawPort !== '') {
          validatePortValue(rawPort)
          effectivePort = rawPort
        }
        appUpdates['server.port'] = rawPort
      }
      if ('contextPath' in payload.application) {
        const rawPath = String(payload.application.contextPath).trim()
        if (rawPath !== '') validateContextPathValue(rawPath)
        appUpdates['server.servlet.context-path'] = rawPath
      }
      const appFieldMap = [
        ['name', 'spring.application.name', '应用名称'],
        ['nacosEnabled', 'spring.cloud.nacos.discovery.enabled', 'Nacos 开关'],
        ['nacosServer', 'nacos.config.server', 'Nacos 地址'],
        ['nacosNamespace', 'nacos.config.namespace', 'Nacos 命名空间'],
        ['nacosGroup', 'nacos.config.group', 'Nacos 分组'],
      ]
      for (const [key, propKey, label] of appFieldMap) {
        if (key in payload.application) {
          const value = String(payload.application[key]).trim()
          validateSingleLine(value, label)
          appUpdates[propKey] = value
        }
      }
      await queueProperties('application.properties', appUpdates)
    }
  }

  if (payload.frame && typeof payload.frame === 'object') {
    const frameUpdates = {}
    const frameFieldMap = framework === 'f9'
      ? [
          ['redisSetting', 'redisSetting', 'Redis 地址'],
          ['epointStartInit', 'epointStartInit', '启动初始化参数'],
          ['workflowCacheEnable', 'Workflow_Cache_Enable', '工作流缓存开关'],
          ['enableSoaFlag', 'enableSoaFlag', 'SOA 服务端开关'],
          ['soaAddress', 'SOAAddress', 'SOA 地址'],
        ]
      : [
          ['redisSetting', 'redisSetting', 'Redis 地址'],
          ['epointStartInit', 'epointStartInit', '启动初始化参数'],
          ['workflowCacheEnable', 'Workflow_Cache_Enable', '工作流缓存开关'],
          ['hotloadDevClassfile', 'hotload.dev.classfile.enabled', 'ClassFile 热加载'],
          ['jarHotloadEnabled', 'jarhotload.watch.enabled', 'JAR 自动监听开关'],
          ['jarHotloadWatchPath', 'jarhotload.watch.path', 'JAR 自动监听目录'],
          ['enableSoaFlag', 'enableSoaFlag', 'SOA 服务端开关'],
          ['soaAddress', 'SOAAddress', 'SOA 地址'],
        ]
    for (const [key, propKey, label] of frameFieldMap) {
      if (key in payload.frame) {
        const value = String(payload.frame[key]).trim()
        validateSingleLine(value, label)
        frameUpdates[propKey] = value
      }
    }
    await queueProperties('epointframe.properties', frameUpdates)
  }

  if (framework === 'f10' && payload.gradle && typeof payload.gradle === 'object') {
    if ('includeBuilds' in payload.gradle) {
      const value = String(payload.gradle.includeBuilds).trim()
      validateSingleLine(value, 'includeBuilds')
      await queueProperties('gradle.properties', { includeBuilds: value })
    }
    if ('defaultProfile' in payload.gradle && payload.gradle.defaultProfile !== '') {
      const nextProfile = String(payload.gradle.defaultProfile).trim()
      if (!project.profiles?.includes(nextProfile)) {
        throw new Error('默认依赖配置不在该项目可选列表中')
      }
      if (nextProfile !== project.defaultProfile) {
        const buildPath = join(project.directory, 'build.gradle.kts')
        const buildText = await readTextOptional(buildPath)
        const updatedBuild = updateBuildPackageProfile(buildText, nextProfile)
        if (updatedBuild !== buildText) writes.push({ fullPath: buildPath, file: 'build.gradle.kts', content: updatedBuild })
      }
    }
  }

  await Promise.all(writes.map(async ({ fullPath, content }) => {
    await mkdir(dirname(fullPath), { recursive: true })
    await writeFile(fullPath, content, 'utf8')
  }))
  writtenFiles.push(...writes.map(item => item.file))

  const proxyTargetDir = payload.frontendDirectory || project.frontend?.directory
  if (payload.syncFrontendProxy === true && proxyTargetDir && /^\d+$/.test(effectivePort)) {
    await syncViteBackendUrl(proxyTargetDir, 'http://localhost:' + effectivePort, writtenFiles, project.directory)
  }
  return { writtenFiles }
}

export async function readConfigFile(project, fileId) {
  const { entry, fullPath } = await resolveConfigFilePath(project.directory, fileId, project.framework || 'f10')
  const exists = await fileExists(fullPath)
  const content = exists ? await readTextOptional(fullPath) : ''
  return { file: { ...entry, exists }, content }
}

export async function writeConfigFile(project, fileId, content) {
  if (typeof content !== 'string') throw new Error('文件内容必须是文本')
  if (Buffer.byteLength(content, 'utf8') > MAX_CONFIG_BYTES) {
    throw new Error('配置文件大小超过 512KB 限制')
  }
  const { entry, fullPath } = await resolveConfigFilePath(project.directory, fileId, project.framework || 'f10')
  await mkdir(dirname(fullPath), { recursive: true })
  await writeFile(fullPath, content, 'utf8')
  return { file: { ...entry, exists: true }, content }
}
