const TOMCAT_GROUP = 'org.apache.tomcat.maven'
const TOMCAT_ARTIFACT = 'tomcat7-maven-plugin'

// Read element offsets so POM updates preserve the original text outside the edit.
export function pomElements(source) {
  const root = { children: [] }
  const stack = [root]
  const tags = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>|<\?[\s\S]*?\?>|<(\/?)([\w.-]+)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/g
  for (const tag of source.matchAll(tags)) {
    const [xml, closing, name] = tag
    if (!name) continue
    const parent = stack.at(-1)
    const end = tag.index + xml.length
    if (closing) {
      if (parent.name !== name) throw new Error('无法读取 Maven XML 配置')
      parent.close = tag.index
      parent.end = end
      stack.pop()
    } else {
      const element = { name, start: tag.index, openEnd: end, close: end, end, children: [] }
      parent.children.push(element)
      if (xml.endsWith('/>')) element.empty = true
      else stack.push(element)
    }
  }
  if (stack.length !== 1) throw new Error('无法读取 Maven XML 配置')
  return root
}

export function xmlChild(node, name) {
  return node?.children.find(element => element.name === name)
}

function xmlValue(source, element) {
  return element ? source.slice(element.openEnd, element.close).replace(/<!--[\s\S]*?-->/g, '').trim()
    .replace(/&(amp|lt|gt|apos|quot);/g, (_, entity) => ({ amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' })[entity]) : ''
}

export function escapeXml(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function declaredTomcat(source, plugins) {
  return plugins?.children.find(plugin =>
    xmlValue(source, xmlChild(plugin, 'groupId')) === TOMCAT_GROUP
    && xmlValue(source, xmlChild(plugin, 'artifactId')) === TOMCAT_ARTIFACT)
}

export function readDeclaredTomcat(source) {
  const project = xmlChild(pomElements(source), 'project')
  const plugins = xmlChild(xmlChild(project, 'build'), 'plugins')
  const plugin = declaredTomcat(source, plugins)
  if (!plugin) return null
  const configuration = xmlChild(plugin, 'configuration')
  return {
    port: xmlValue(source, xmlChild(configuration, 'port')),
    path: xmlValue(source, xmlChild(configuration, 'path')),
    inheritable: xmlValue(source, xmlChild(plugin, 'inherited')) !== 'false',
    replacesConfiguration: Boolean(configuration && /\bcombine\.self\s*=\s*(['"])override\1/.test(
      source.slice(configuration.start, configuration.openEnd),
    )),
  }
}

export function readLocalRepository(source) {
  const settings = xmlChild(pomElements(source), 'settings')
  return xmlValue(source, xmlChild(settings, 'localRepository'))
}

export function appendXml(source, parent, value) {
  return parent.empty
    ? source.slice(0, parent.openEnd - 2) + '>' + value + '</' + parent.name + '>' + source.slice(parent.openEnd)
    : source.slice(0, parent.close) + value + source.slice(parent.close)
}

function writeXmlFields(source, element, fields) {
  let added = ''
  const replacements = []
  for (const [name, xml] of Object.entries(fields)) {
    const current = xmlChild(element, name)
    if (current) replacements.push({ current, xml })
    else added += xml
  }

  let result = added ? appendXml(source, element, added) : source
  for (const { current, xml } of replacements.sort((a, b) => b.current.start - a.current.start)) {
    result = result.slice(0, current.start) + xml + result.slice(current.end)
  }
  return result
}

function projectElement(source) {
  const project = xmlChild(pomElements(source), 'project')
  if (!project) throw new Error('pom.xml 中未找到 Maven 工程')
  return project
}

export function withTomcatConfiguration(source, fields) {
  const project = projectElement(source)
  const build = xmlChild(project, 'build')
  const plugins = xmlChild(build, 'plugins')
  const plugin = declaredTomcat(source, plugins)
  const configuration = xmlChild(plugin, 'configuration')
  if (configuration) return writeXmlFields(source, configuration, fields)
  const configXml = '<configuration>' + Object.values(fields).join('') + '</configuration>'
  if (plugin) return appendXml(source, plugin, configXml)
  const pluginXml = '<plugin><groupId>' + TOMCAT_GROUP + '</groupId><artifactId>' + TOMCAT_ARTIFACT
    + '</artifactId>' + configXml + '</plugin>'
  if (plugins) return appendXml(source, plugins, pluginXml)
  const pluginsXml = '<plugins>' + pluginXml + '</plugins>'
  return build ? appendXml(source, build, pluginsXml) : appendXml(source, project, '<build>' + pluginsXml + '</build>')
}

export function withPomProperties(source, properties) {
  const project = projectElement(source)
  const current = xmlChild(project, 'properties')
  const fields = Object.fromEntries(Object.entries(properties).map(([name, value]) =>
    [name, '<' + name + '>' + escapeXml(value) + '</' + name + '>']))
  return current ? writeXmlFields(source, current, fields)
    : appendXml(source, project, '<properties>' + Object.values(fields).join('') + '</properties>')
}
