// 应用日志的“只看错误”过滤：保留 Java 异常栈，跳过穿插在异常里的 GC 记录。
// 客户端面板（构建时内联）与 MCP 状态工具（epoint_runner_status）共用同一份纯函数。
export function isGcLog(line) {
  // JDK 8 的时间戳可选。新版 JVM 用 [gc]、[gc,heap] 等标签。
  return (/^\s*(?:\d{4}-\d\d-\d\dT[\d:.+-]+Z?:\s*)?(?:\d+(?:\.\d+)?:\s*)?\[(?:Full )?GC(?:--)?\s+(?:\(|\[|\d|pause\b|remark\b|cleanup\b|concurrent-)/.test(line)
    || /^\s*(?:\[[^\]]+\])*\[gc(?:,[\w-]+)*\s*\]/.test(line))
    && !line.includes('OutOfMemoryError')
}

const exceptionHeader = /^\s*(?:Exception in thread "[^"]+"\s+)?(?:[\w$]+\.)*[\w$]*(?:Exception|Error)(?::|$)/

export function isError(line) {
  return /\b(?:ERROR|FATAL|SEVERE|BUILD FAILED|BUILD FAILURE)\b|^\s*Caused by:|\b\w+(?:Exception|Error):/i.test(line)
    || exceptionHeader.test(line)
}

export function filterLogs(logs, view, errorsOnly, text) {
  const matches = index => !text || logs[index].toLowerCase().includes(text)
  const visible = []
  let trace = []
  function finishTrace() {
    if (trace.some(matches)) visible.push(...trace)
    trace = []
  }
  for (let i = 0; i < logs.length; i++) {
    const line = logs[i]
    // 穿插在异常里的 GC 记录不应截断调用栈。
    if ((view !== 'all' || errorsOnly) && isGcLog(line) !== (view === 'gc')) continue
    if (!errorsOnly) {
      if (matches(i)) visible.push(i)
    } else if (trace.length && (exceptionHeader.test(line)
      || /^\s*(?:at\s+\S+\(|Caused by:|Suppressed:|\.\.\. \d+ (?:more|common frames omitted))/.test(line))) {
      trace.push(i)
    } else {
      if (trace.length) finishTrace()
      if (isError(line)) trace.push(i)
    }
  }
  finishTrace()
  return { lines: visible.map(i => logs[i]), lastIndex: visible.at(-1) ?? -1 }
}
