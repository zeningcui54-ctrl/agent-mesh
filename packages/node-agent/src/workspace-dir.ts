import type { Stats } from 'node:fs'
import { lstat, mkdir, readdir, realpath, statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import type { HostDirEntry, HostDiskInfo, HostFsListResult, WorkspaceDirResult } from '@agent-mesh/shared'

export interface WorkspaceDirOptions {
  platform?: string
  homedir?: string
  workspacesRoot?: string
  driveLetters?: string[]
  statfs?: (target: string) => Promise<{ blocks: number; bsize: number; bfree: number }>
  /** Aborts before the next write step; nothing is created once it is aborted. */
  signal?: AbortSignal
}

type DirectoryState = 'missing' | 'symlink' | 'file' | { real: string }

const MAX_PATH_LENGTH = 4096
const MAX_ENTRIES = 200
const MAX_NAME_LENGTH = 80
const GB = 1024 ** 3
const CONTROL = /[\u0000-\u001f\u007f]/u
const RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3]|conin\$|conout\$)/iu
const NOISE_DIRS = new Set(['$recycle.bin', 'system volume information', 'recovery', 'config.msi', 'msocache'])
const PATH_INVALID = '路径不合法：必须是目标主机的本机绝对路径，不能包含 ..、控制字符或网络共享路径。'
const NAME_INVALID = '目录名称不合法：仅允许 1-80 个字符，不能包含 / \\ : * ? " < > | 或控制字符，不能以点或空格结尾，也不能使用保留设备名。'
const CANCELLED = '请求已取消或超时，未创建目录。'

const errno = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code
// The runtime default locale; typed loosely because `localeCompare` types it as a union of known ICU locale names.
const defaultLocale = undefined as unknown as NodeJS.Platform
const pathTools = (platform: string) => platform === 'win32' ? win32 : posix

function hasValue(value: unknown) {
  return value !== undefined && value !== null && value !== ''
}

function reservedSegment(segment: string) {
  // Windows treats the part before the first dot as the device name (NUL.txt is NUL).
  return RESERVED_NAME.test(segment.split('.')[0] ?? '')
}

/** Returns the normalised absolute path, or undefined when it must be rejected. Root directories are allowed. */
export function validateHostPath(value: unknown, platform: string = process.platform): string | undefined {
  if (typeof value !== 'string' || !value || value.length > MAX_PATH_LENGTH || CONTROL.test(value)) return undefined
  if (platform === 'win32') {
    // Drive-absolute only (`C:`, `C:\`, `C:\dir`); this rejects UNC and device paths (`\\...`).
    if (!/^[A-Za-z]:[\\/]?$/u.test(value) && !/^[A-Za-z]:[\\/]/u.test(value)) return undefined
  } else if (!value.startsWith('/') || value.startsWith('//')) {
    return undefined
  }
  const segments = value.split(/[\\/]+/u).slice(1)
  if (segments.includes('..')) return undefined
  if (platform === 'win32' && segments.some(segment => segment && reservedSegment(segment))) return undefined
  if (platform === 'win32' && /^[A-Za-z]:$/u.test(value)) return `${value.toUpperCase()}\\`
  const paths = pathTools(platform)
  let normalized = paths.normalize(value)
  if (platform === 'win32') normalized = `${normalized[0]?.toUpperCase()}${normalized.slice(1)}`
  while (normalized.length > paths.parse(normalized).root.length && normalized.endsWith(paths.sep)) normalized = normalized.slice(0, -1)
  return normalized
}

function validateDirName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const name = value.trim()
  if (!name || name.length > MAX_NAME_LENGTH || name === '.' || name === '..' || CONTROL.test(name)) return undefined
  if (/[\/\\:*?"<>|]/u.test(name) || /[. ]$/u.test(name) || reservedSegment(name)) return undefined
  return name
}

function describe(error: unknown, fallback: string) {
  const code = errno(error)
  return typeof code === 'string' && code !== 'ENOENT' ? `${fallback}（${code}）` : fallback
}

/** Classifies a path without following links. */
async function inspectDirectory(target: string): Promise<DirectoryState> {
  let stats
  try { stats = await lstat(target) } catch (error) {
    if (errno(error) === 'ENOENT') return 'missing'
    throw error
  }
  if (stats.isSymbolicLink()) return 'symlink'
  if (!stats.isDirectory()) return 'file'
  return { real: await realpath(target).catch(() => target) }
}

function roundGb(bytes: number) {
  return Math.round((bytes / GB) * 10) / 10
}

/** Fails closed when any existing ancestor of the target is a symbolic link. */
async function assertRealAncestors(target: string, platform: string) {
  const paths = pathTools(platform)
  for (let current = paths.dirname(target); ; current = paths.dirname(current)) {
    const stats = await lstat(current).catch((error: unknown) => {
      if (errno(error) === 'ENOENT') return undefined
      throw error
    })
    if (stats?.isSymbolicLink()) throw new Error('上级目录是符号链接，拒绝作为工作目录。')
    if (paths.parse(current).root === current) return
  }
}

/**
 * Creates the missing tail of `target` one segment at a time, starting from the
 * deepest ancestor that already exists. Every step re-checks the parent it is
 * about to write into and the directory it just made, so nothing is ever
 * created through a symbolic link or inside a non-directory.
 */
async function mkdirSafely(target: string, platform: string, signal?: AbortSignal) {
  const paths = pathTools(platform)
  const chain: string[] = []
  for (let current = target; ; current = paths.dirname(current)) {
    chain.unshift(current)
    if (paths.parse(current).root === current) break
  }
  const probe = async (path: string) => {
    try { return await lstat(path) } catch (error) {
      if (errno(error) === 'ENOENT') return undefined
      throw error
    }
  }
  const assertReal = (path: string, stats: Stats | undefined) => {
    if (!stats) throw new Error(`目录不存在或无法访问：${path}`)
    if (stats.isSymbolicLink()) throw new Error('上级目录是符号链接，拒绝作为工作目录。')
    if (!stats.isDirectory()) throw new Error(`上级目录不是目录：${path}`)
  }
  let base = chain.length - 1
  while (base > 0 && !(await probe(chain[base]!))) base--
  for (let index = base; index < chain.length; index++) {
    const current = chain[index]!
    if (signal?.aborted) throw new Error(CANCELLED)
    let stats = await probe(current)
    if (!stats) {
      // Recheck right after the async lstat so a late abort never starts mkdir.
      if (signal?.aborted) throw new Error(CANCELLED)
      await mkdir(current)
      stats = await probe(current)
    }
    // Every existing or freshly made segment must be a real directory before the next step continues.
    assertReal(current, stats)
  }
}

async function listDisks(platform: string, options: WorkspaceDirOptions): Promise<HostDiskInfo[]> {
  const measure = options.statfs ?? statfs
  const toDisk = (path: string, name: string, stats: { blocks: number; bsize: number; bfree: number }): HostDiskInfo | undefined => {
    const totalGb = roundGb(stats.blocks * stats.bsize)
    if (!Number.isFinite(totalGb) || totalGb <= 0) return undefined
    return { path, name, totalGb, freeGb: Math.max(0, roundGb(stats.bfree * stats.bsize)) }
  }
  if (platform === 'win32') {
    const letters = options.driveLetters ?? [...'ABCDEFGHIJKLMNOPQRSTUVWXYZ']
    const results = await Promise.all(letters.map(async letter => {
      try { return toDisk(`${letter}:\\`, `${letter} 盘`, await measure(`${letter}:\\`)) } catch { return undefined }
    }))
    return results.filter((disk): disk is HostDiskInfo => !!disk)
  }
  try {
    const root = toDisk('/', '根目录 (/)', await measure('/'))
    return root ? [root] : []
  } catch {
    return []
  }
}

function inside(parent: string, child: string, platform: string) {
  const paths = pathTools(platform)
  const relative = paths.relative(parent, child)
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${paths.sep}`) && !paths.isAbsolute(relative)
}

export async function listHostFs(request: { path?: string } = {}, options: WorkspaceDirOptions = {}): Promise<HostFsListResult> {
  const platform = options.platform ?? process.platform
  const paths = pathTools(platform)
  const { signal } = options
  try {
    const disks = await listDisks(platform, options)
    const home = options.homedir ?? homedir()
    const quickPaths: HostDirEntry[] = [
      { name: '用户目录', path: home },
      { name: '默认工作区', path: paths.join(home, 'AgentMeshWorkspaces') },
    ]
    if (!hasValue(request.path)) return { ok: true, platform, disks, quickPaths, entries: [] }
    const target = validateHostPath(request.path, platform)
    if (!target) return { ok: false, detail: PATH_INVALID }
    if (signal?.aborted) return { ok: false, detail: '请求已取消或超时，未读取目录。' }
    // Ancestors are checked on the raw path before anything resolves links along it.
    await assertRealAncestors(target, platform)
    const state = await inspectDirectory(target)
    if (state === 'missing') return { ok: false, detail: '目录不存在或无法访问。' }
    if (state === 'symlink') return { ok: false, detail: '目标路径是符号链接，拒绝浏览。' }
    if (state === 'file') return { ok: false, detail: '目标路径不是目录。' }
    const resolvedPath = state.real
    const dirents = await readdir(target, { withFileTypes: true })
    const folders = dirents
      .filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !NOISE_DIRS.has(entry.name.toLowerCase()))
      .map(entry => entry.name)
      .sort((left, right) => left.localeCompare(right, defaultLocale, { numeric: true }))
    const parentPath = paths.parse(resolvedPath).root === resolvedPath ? undefined : paths.dirname(resolvedPath)
    return {
      ok: true, platform, currentPath: resolvedPath, ...(parentPath ? { parentPath } : {}), disks, quickPaths,
      entries: folders.slice(0, MAX_ENTRIES).map(name => ({ name, path: paths.join(resolvedPath, name) })),
      truncated: folders.length > MAX_ENTRIES,
    }
  } catch (error) {
    return { ok: false, detail: `读取目录失败：${describe(error, error instanceof Error ? error.message : String(error))}` }
  }
}

export async function ensureWorkspaceDir(request: { path?: string; parentPath?: string; name?: string } = {}, options: WorkspaceDirOptions = {}): Promise<WorkspaceDirResult> {
  const platform = options.platform ?? process.platform
  const paths = pathTools(platform)
  const { signal } = options
  const fail = (detail: string): WorkspaceDirResult => ({ ok: false, detail })
  try {
    if (signal?.aborted) return fail(CANCELLED)
    const { path, parentPath, name } = request
    if (hasValue(path) && (hasValue(parentPath) || hasValue(name))) return fail('完整路径模式不能同时指定父目录或目录名称。')
    let parent: string | undefined
    let target: string
    if (hasValue(path)) {
      const full = validateHostPath(path, platform)
      if (!full || paths.parse(full).root === full) {
        return fail('路径不合法：必须是不含 .. 的完整绝对路径，不能是磁盘根目录、网络共享或设备路径。')
      }
      target = full
    } else {
      const validName = validateDirName(name)
      if (hasValue(parentPath)) {
        const validParent = validateHostPath(parentPath, platform)
        if (!validParent) return fail(PATH_INVALID)
        if (!validName) return fail(NAME_INVALID)
        parent = validParent
      } else if (hasValue(name)) {
        if (!validName) return fail(NAME_INVALID)
        parent = validateHostPath(options.workspacesRoot ?? paths.join(options.homedir ?? homedir(), 'AgentMeshWorkspaces'), platform)
      } else {
        return fail('请提供目录名称、父目录或完整路径。')
      }
      if (!parent) return fail(PATH_INVALID)
      const label = hasValue(parentPath) ? '父目录' : '默认工作区根目录'
      // The raw, normalised parent is checked before `inspectDirectory` can resolve links inside it.
      await assertRealAncestors(parent, platform)
      if (signal?.aborted) return fail(CANCELLED)
      let state = await inspectDirectory(parent).catch((error: unknown) => { throw new Error(describe(error, `${label}不存在或无法访问。`)) })
      if (state === 'missing' && !hasValue(parentPath)) {
        await mkdirSafely(parent, platform, signal)
        state = await inspectDirectory(parent).catch((error: unknown) => { throw new Error(describe(error, `${label}不存在或无法访问。`)) })
      }
      if (state === 'missing') throw new Error(`${label}不存在。`)
      if (state === 'symlink') throw new Error(`${label}是符号链接，拒绝作为工作目录。`)
      if (state === 'file') throw new Error(`${label}不是目录。`)
      parent = state.real
      target = paths.join(parent, validName)
    }
    await assertRealAncestors(target, platform)
    if (signal?.aborted) return fail(CANCELLED)
    const inspectTarget = () => inspectDirectory(target).catch((error: unknown) => { throw new Error(describe(error, '目标路径无法访问。')) })
    let state = await inspectTarget()
    if (state === 'symlink') return fail('目标路径是符号链接，拒绝作为工作目录。')
    if (state === 'file') return fail('目标路径已存在同名文件，无法创建为目录。')
    let created = false
    if (state === 'missing') {
      await mkdirSafely(target, platform, signal)
      state = await inspectTarget()
      if (state === 'symlink') return fail('目标路径是符号链接，拒绝作为工作目录。')
      if (state === 'file') return fail('目标路径已存在同名文件，无法创建为目录。')
      if (state === 'missing') return fail('目标目录未能创建。')
      created = true
    }
    const realTarget = state.real
    const boundary = parent ?? await realpath(paths.dirname(target)).catch(() => paths.dirname(target))
    if (!inside(boundary, realTarget, platform)) return fail('目标路径不在所选父目录范围内，已拒绝。')
    return { ok: true, path: realTarget, created, detail: created ? '已新建工作目录。' : '目录已存在，已自动选用。' }
  } catch (error) {
    if (signal?.aborted) return fail(CANCELLED)
    return { ok: false, detail: `创建工作目录失败：${error instanceof Error ? error.message : String(error)}` }
  }
}
