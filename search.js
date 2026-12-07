// 全局文件内容搜索：遍历工程目录下的文本文件，按关键字（不区分大小写）匹配行
import { readdir, readFile, stat } from 'node:fs/promises'
import { basename, extname, join, relative } from 'node:path'

// 视为文本的扩展名白名单，其余（jar/class/图片等二进制）直接跳过
const TEXT_EXTENSIONS = new Set([
  '.java', '.xml', '.properties', '.yml', '.yaml', '.json', '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.vue', '.html', '.htm', '.css', '.scss', '.less', '.sql', '.md', '.txt', '.gradle', '.kts',
  '.jsp', '.tag', '.tld', '.ini', '.cfg', '.conf', '.vm', '.ftl', '.bat', '.sh', '.cmd', '.ps1',
])
// 不进入的目录名（构建产物、依赖、版本库、临时目录等）
const SKIP_DIR_NAMES = new Set([
  'build', 'target', 'node_modules', 'dist', 'logs', 'log', 'out', 'bin', 'classes', 'lib',
  'tmp', 'temp', 'coverage', 'vendor', '__pycache__', 'test-results', 'playwright-report',
  '.gradle', '.apt_generated',
])
const MAX_FILE_BYTES = 512 * 1024
const MAX_LINE_CHARS = 240
const MAX_HITS_PER_FILE = 20
const MAX_TOTAL_HITS = 400
const MAX_FILES_SCANNED = 4000
const MAX_WALK_DEPTH = 12
const MAX_SCAN_MS = 15000
const SCAN_CONCURRENCY = 16

export async function searchProjectFiles(directory, rawQuery) {
  const query = String(rawQuery || '').trim()
  const started = Date.now()
  if (!query) {
    return { query, elapsedMs: 0, totalMatches: 0, fileCount: 0, truncated: false, filesScanned: 0, results: [] }
  }
  const needle = query.toLowerCase()
  let filesScanned = 0
  let totalMatches = 0
  let truncated = false
  const groups = []

  // 预算耗尽（总命中/扫描文件数/耗时超限）时置截断标记
  function budgetExhausted() {
    if (totalMatches >= MAX_TOTAL_HITS || filesScanned >= MAX_FILES_SCANNED || Date.now() - started > MAX_SCAN_MS) {
      truncated = true
      return true
    }
    return false
  }

  // 第一阶段：遍历目录树，收集待扫描的文本文件路径
  const pendingFiles = []
  async function collect(dir, depth) {
    if (truncated || budgetExhausted() || pendingFiles.length >= MAX_FILES_SCANNED) return
    let entries = []
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (truncated || budgetExhausted() || pendingFiles.length >= MAX_FILES_SCANNED) return
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.') || SKIP_DIR_NAMES.has(entry.name.toLowerCase())) continue
        if (depth >= MAX_WALK_DEPTH) {
          truncated = true
          continue
        }
        await collect(join(dir, entry.name), depth + 1)
      } else if (entry.isFile()) {
        if (!TEXT_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
        pendingFiles.push(join(dir, entry.name))
      }
    }
  }
  await collect(directory, 0)

  // 第二阶段：并发读取并匹配（结果顺序无关，最终统一排序）
  let cursor = 0
  async function worker() {
    while (!truncated && cursor < pendingFiles.length && !budgetExhausted()) {
      const fullPath = pendingFiles[cursor++]
      let size = 0
      try {
        size = (await stat(fullPath)).size
      } catch {
        continue
      }
      if (size <= 0 || size > MAX_FILE_BYTES) continue
      let text = ''
      try {
        text = await readFile(fullPath, 'utf8')
      } catch {
        continue
      }
      filesScanned++
      if (filesScanned >= MAX_FILES_SCANNED) truncated = true
      const lines = text.split(/\r?\n/)
      const hits = []
      let fileTruncated = false
      for (let i = 0; i < lines.length; i++) {
        if (totalMatches + hits.length >= MAX_TOTAL_HITS) {
          truncated = true
          fileTruncated = true
          break
        }
        const line = lines[i]
        if (!line.toLowerCase().includes(needle)) continue
        if (hits.length >= MAX_HITS_PER_FILE) {
          fileTruncated = true
          break
        }
        hits.push({ line: i + 1, text: line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) + '…' : line })
      }
      if (!hits.length) continue
      totalMatches += hits.length
      if (totalMatches >= MAX_TOTAL_HITS) truncated = true
      groups.push({
        path: fullPath,
        relPath: relative(directory, fullPath).replace(/\\/g, '/'),
        name: basename(fullPath),
        truncated: fileTruncated,
        hits,
      })
    }
  }
  await Promise.all(Array.from({ length: SCAN_CONCURRENCY }, () => worker()))

  groups.sort((a, b) => b.hits.length - a.hits.length || a.relPath.localeCompare(b.relPath))
  return {
    query,
    elapsedMs: Date.now() - started,
    totalMatches,
    fileCount: groups.length,
    truncated,
    filesScanned,
    results: groups,
  }
}
