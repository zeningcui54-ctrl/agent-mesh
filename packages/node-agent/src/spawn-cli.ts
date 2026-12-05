import { execFile, spawn } from 'node:child_process'
import { access, readFile, realpath, stat } from 'node:fs/promises'
import { basename, delimiter, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { withWindowsProxyEnv } from './windows-proxy.js'

const exec = promisify(execFile)

export interface CliOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  input?: string
  signal?: AbortSignal
  stdout?: (line: string) => void
  stderr?: (line: string) => void
}

export interface CliResult {
  code: number | null
  stdout: string
  stderr: string
}

export interface NodeRuntime {
  executable: string
  env: NodeJS.ProcessEnv
}

async function exists(path: string) {
  return access(path).then(() => true, () => false)
}

function pathEntries(env: NodeJS.ProcessEnv) {
  const pathKey = Object.keys(env).find(name => name.toLowerCase() === 'path')
  return (pathKey ? env[pathKey] ?? '' : '').split(delimiter)
    .map(path => path.trim().replace(/^"|"$/gu, '')).filter(isAbsolute)
}

/**
 * Electron ships a GUI executable at process.execPath. Launching it for a CLI
 * entry point starts a second desktop instance (single-instance popups) instead
 * of Node. Prefer a real Node binary and only fall back to the Electron binary
 * with ELECTRON_RUN_AS_NODE so it never enters GUI mode.
 */
export async function resolveNodeRuntime(env: NodeJS.ProcessEnv): Promise<NodeRuntime> {
  if (!process.versions.electron) return { executable: process.execPath, env }
  let candidate: string | undefined
  if (process.platform === 'win32') {
    const found = await resolveWindowsCommand('node', env)
    if (isAbsolute(found) && /\.exe$/iu.test(found)) candidate = found
    if (!candidate) {
      for (const path of pathEntries(env)) {
        const exe = join(path, 'node.exe')
        if (await exists(exe)) { candidate = exe; break }
      }
    }
  } else {
    for (const path of pathEntries(env)) {
      const found = join(path, 'node')
      if (await exists(found)) { candidate = found; break }
    }
  }
  if (candidate && candidate !== process.execPath) return { executable: candidate, env }
  return { executable: process.execPath, env: { ...env, ELECTRON_RUN_AS_NODE: '1' } }
}

export async function resolveWindowsCommand(command: string, env: NodeJS.ProcessEnv, cwd?: string) {
  if (isAbsolute(command)) return command
  if (/[\\/]/u.test(command)) return resolve(cwd ?? process.cwd(), command)
  const pathKey = Object.keys(env).find(name => name.toLowerCase() === 'path')
  const paths = (pathKey ? env[pathKey] ?? '' : '').split(delimiter)
    .map(path => path.trim().replace(/^"|"$/gu, '')).filter(isAbsolute)
  const suffixes = extname(command) ? [''] : ['.exe', '.cmd', '.bat', '.com']
  // PATH is already Unicode. Reading where.exe stdout would depend on the
  // console code page and can corrupt executable paths on Windows.
  for (const path of paths) {
    for (const suffix of suffixes) {
      const candidate = join(path, `${command}${suffix}`)
      if (await access(candidate).then(() => true, () => false)) return candidate
    }
  }
  return command
}

async function windowsCommand(command: string, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<{ executable: string; args: string[]; verbatim: boolean; env?: NodeJS.ProcessEnv }> {
  const executable = await resolveWindowsCommand(command, env, cwd)
  if (!/\.(cmd|bat)$/i.test(executable)) return { executable, args, verbatim: false }

  const safeChildFile = async (baseDir: string, relEntry: string) => {
    const baseReal = await realpath(baseDir).catch(() => undefined)
    if (!baseReal) return undefined
    const candidate = resolve(baseReal, relEntry)
    const targetReal = await realpath(candidate).catch(() => undefined)
    if (!targetReal) return undefined
    const rel = relative(baseReal, targetReal)
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined
    const info = await stat(targetReal).catch(() => undefined)
    return info?.isFile() ? targetReal : undefined
  }

  // npm shims forward all arguments to a JS entry point. Launch that entry point
  // directly so every argument keeps its original value. The runtime must be
  // able to run as Node; packaged Electron GUI binaries are not acceptable.
  const shim = await readFile(executable, 'utf8').catch(() => '')
  const entry = /"%_prog%"\s+"%dp0%[\\/]?([^"\r\n]+)"\s+%\*/i.exec(shim)?.[1]
  if (entry && /\.(?:c?js|mjs)$/i.test(extname(entry))) {
    const main = await safeChildFile(dirname(executable), entry)
    if (main) {
      const runtime = await resolveNodeRuntime(env)
      return { executable: runtime.executable, args: [main, ...args], verbatim: false, env: runtime.env }
    }
  }

  // Verified PowerShell wrapper shims (e.g. cursor-agent.cmd) forward straight to
  // a sibling .ps1. Launch the trusted system powershell.exe directly with
  // -WindowStyle Hidden so background probes never flash a cmd/PowerShell console.
  const psLine = shim
    .split(/\r?\n/u)
    .map(line => line.trim())
    .find(line => line && !/^(?:rem\b|::|@?echo\b)/iu.test(line) && /powershell(?:\.exe)?\b[^\r\n]*-File\s+"(?:%SCRIPT_DIR%|%~dp0)[\\/]?[^"\r\n]+\.ps1"\s+%\*$/iu.test(line))
  const psRel = psLine && /-File\s+"(?:%SCRIPT_DIR%|%~dp0)[\\/]?([^"\r\n]+\.ps1)"\s+%\*$/iu.exec(psLine)?.[1]
  if (psLine && psRel) {
    const psScript = await safeChildFile(dirname(executable), psRel)
    const systemRoot = env.SystemRoot || process.env.SystemRoot
    const powershell = systemRoot ? join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : undefined
    if (psScript && powershell && await exists(powershell)) {
      const bypass = /-ExecutionPolicy\s+Bypass\b/iu.test(psLine)
      const psArgs = ['-WindowStyle', 'Hidden', '-NoProfile', ...(bypass ? ['-ExecutionPolicy', 'Bypass'] : []), '-File', psScript, ...args]
      const nextEnv = /CURSOR_INVOKED_AS/iu.test(shim) ? { ...env, CURSOR_INVOKED_AS: basename(executable) } : undefined
      return { executable: powershell, args: psArgs, verbatim: false, ...(nextEnv ? { env: nextEnv } : {}) }
    }
  }

  const words = [executable, ...args]
  if (words.some(word => /[&|<>^%!"\u0000-\u001f]/u.test(word))) {
    throw new Error('Batch command contains characters that cannot safely be passed through cmd.exe')
  }
  // /s removes the outer quotes. Only batch files need cmd.exe.
  const commandLine = `"${words.map(word => `"${word}"`).join(' ')}"`
  return { executable: env.ComSpec || env.COMSPEC || 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', commandLine], verbatim: true }
}

function collect(stream: NodeJS.ReadableStream, onLine?: (line: string) => void) {
  let tail = ''
  let pending = ''
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    tail = (tail + chunk).slice(-32_768)
    if (!onLine) return
    const lines = (pending + chunk).split(/\r?\n/u)
    pending = lines.pop() ?? ''
    for (const line of lines) onLine(line)
  })
  return () => {
    if (pending) onLine?.(pending)
    pending = ''
    return tail
  }
}

function terminateTree(pid: number) {
  if (process.platform === 'win32') {
    return exec('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }).then(() => {}, () => {})
  }
  try { process.kill(-pid, 'SIGKILL') } catch { /* Already exited. */ }
  return Promise.resolve()
}

export async function spawnCli(command: string, args: string[], options: CliOptions = {}): Promise<CliResult> {
  options.signal?.throwIfAborted()
  if (options.cwd) {
    const info = await stat(options.cwd).catch(() => undefined)
    if (!info?.isDirectory()) {
      throw new Error(`工作目录在当前主机上不存在或不可访问：${options.cwd}（跨主机协作请在「跨主机目录映射」中为该主机选择可访问路径）`)
    }
  }
  const baseEnv = options.env ?? process.env
  const target: { executable: string; args: string[]; verbatim: boolean; env?: NodeJS.ProcessEnv } = process.platform === 'win32'
    ? await windowsCommand(command, args, baseEnv, options.cwd)
    : { executable: command, args, verbatim: false }
  const env = target.env ?? baseEnv
  const childEnv = process.platform === 'win32' ? await withWindowsProxyEnv(env) : env
  options.signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(target.executable, target.args, {
      cwd: options.cwd,
      env: childEnv,
      windowsHide: true,
      windowsVerbatimArguments: target.verbatim,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    const stdout = collect(child.stdout, options.stdout)
    const stderr = collect(child.stderr, options.stderr)
    let termination: Promise<void> | undefined
    const abort = () => { if (child.pid) termination ??= terminateTree(child.pid) }
    options.signal?.addEventListener('abort', abort, { once: true })
    if (options.signal?.aborted) abort()
    child.stdin.on('error', () => { /* A CLI may exit before consuming its input. */ })
    child.stdin.end(options.input ?? '', 'utf8')
    child.once('error', reject)
    child.once('close', code => {
      options.signal?.removeEventListener('abort', abort)
      const result = { code, stdout: stdout(), stderr: stderr() }
      void Promise.resolve(termination).then(() => {
        if (options.signal?.aborted) reject(options.signal.reason)
        else resolve(result)
      })
    })
  })
}
