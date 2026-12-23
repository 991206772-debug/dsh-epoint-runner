import { spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('./win-job.ps1', import.meta.url))

function quote(value) {
  if (typeof value !== 'string' || /["%\r\n\0]/.test(value)) throw new Error('启动参数含不支持的字符')
  return !value || /[\s&|<>^()]/.test(value) ? '"' + value + '"' : value
}

export function spawnWindowsTerminal({ argv, cwd, env, signal }, baseEnv, pwsh) {
  signal?.throwIfAborted()
  // Only runner.js constructs the cmd prefix. No caller-provided shell syntax.
  if (argv[7] !== '&&' || !argv[8]) throw new Error('无效的启动命令')
  const command = quote(argv[4]) + ' 65001 >nul && ' + argv.slice(8).map(quote).join(' ')
  const childEnv = { ...baseEnv, ...env }
  if (childEnv.Path !== undefined) {
    childEnv.PATH = env?.Path ?? env?.PATH ?? childEnv.Path
    delete childEnv.Path
  }
  const child = spawn(pwsh, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', script], {
    cwd, env: childEnv, windowsHide: true, stdio: 'pipe',
  })
  const output = new PassThrough()
  child.stdout.pipe(output, { end: false })
  child.stderr.pipe(output, { end: false })
  child.stdin.on('error', () => {}) // the owner may already have exited
  const done = new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', code => {
      output.end()
      resolve({ exitCode: code ?? 1 })
    })
  })
  child.stdin.write(command + '\n')
  // stopKey aborts preparation before requesting SIGINT. Never bind spawn to that signal.
  return {
    output, done,
    async signalForeground() {
      if (child.stdin.writable) child.stdin.write('interrupt\n')
    },
    async terminate() {
      // Closing the sole Job handle cleans up only this invocation, even if cmd has exited.
      if (child.exitCode == null) child.kill()
    },
  }
}
