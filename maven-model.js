import { resolve } from 'node:path'
import { readDeclaredTomcat } from './maven-xml.js'

export const PROFILE_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/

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

export function pomCoordinateContext(pom, properties) {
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

export function dependencyCoordinates(pom, inheritedProperties, profile = '') {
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

export function mergeTomcat(parent, declared) {
  const inherited = parent?.inheritable ? parent : null
  if (!declared) return inherited
  if (!inherited || declared.replacesConfiguration) return declared
  return { ...declared, port: declared.port || inherited.port, path: declared.path || inherited.path }
}

export function inheritedTomcatProperty(value, name) {
  return !value || value === '$' + '{' + name + '}' ? name : ''
}

export function resolveMavenBuildPaths(pom, directory) {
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

export function withF9MavenProfile(project, profile) {
  const profiles = project.maven?.profileTopologies
  if (!profile || !profiles || !Object.hasOwn(profiles, profile)) return project
  return { ...project, maven: { ...project.maven, syncReactor: undefined, ...profiles[profile] } }
}
