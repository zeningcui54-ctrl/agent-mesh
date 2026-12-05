import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, parse, sep } from 'node:path'
import { afterEach, expect, test, vi } from 'vitest'
import { ensureWorkspaceDir, listHostFs, validateHostPath } from '@agent-mesh/node-agent'

const isWindows = process.platform === 'win32'
const NOISE = new Set(['$recycle.bin', 'system volume information', 'recovery', 'config.msi', 'msocache'])
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function tempDir(prefix = 'agent-mesh-wsdir-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  return realpath(dir)
}

async function makeSymlink(target: string, link: string) {
  await symlink(target, link, isWindows ? 'junction' : 'dir')
}

const gib = (gigabytes: number) => ({ blocks: gigabytes * 2 ** 20, bsize: 1024, bfree: gigabytes * 2 ** 19 })

test('validateHostPath accepts drive roots and canonicalises C: on win32', () => {
  expect(validateHostPath('C:', 'win32')).toBe('C:\\')
  expect(validateHostPath('c:\\', 'win32')).toBe('C:\\')
  expect(validateHostPath('C:/Users/demo/', 'win32')).toBe('C:\\Users\\demo')
  expect(validateHostPath('F:\\工作\\项目', 'win32')).toBe('F:\\工作\\项目')
  for (const invalid of ['C:\\a\\..\\b', 'C:\\..', '\\\\srv\\share', '\\\\.\\C:', '\\\\?\\C:\\x', 'relative', 'C:relative', 'C:\\a\\NUL', 'C:\\a\\nul.txt', 'C:\\a\u0000b', 'C:\\a\nb', '', 'x'.repeat(4097), 42, null]) {
    expect(validateHostPath(invalid, 'win32'), String(invalid)).toBeUndefined()
  }
  expect(validateHostPath('/', 'linux')).toBe('/')
  expect(validateHostPath('/home/demo/', 'linux')).toBe('/home/demo')
  for (const invalid of ['//srv/share', '/a/../b', 'C:\\Windows', 'relative', '/a\u0000b', '']) {
    expect(validateHostPath(invalid, 'linux'), invalid).toBeUndefined()
  }
})

test('listHostFs enumerates win32 drives through native statfs and skips empty or missing letters', async () => {
  const statfs = vi.fn(async (target: string) => {
    if (target === 'C:\\') return gib(500.04)
    if (target === 'D:\\') return { blocks: 0, bsize: 4096, bfree: 0 }
    throw Object.assign(new Error('no such drive'), { code: 'ENOENT' })
  })
  const result = await listHostFs(undefined, { platform: 'win32', driveLetters: ['C', 'D', 'Q'], statfs, homedir: 'C:\\Users\\demo' })
  expect(statfs.mock.calls.map(call => call[0])).toEqual(['C:\\', 'D:\\', 'Q:\\'])
  expect(result).toEqual({
    ok: true, platform: 'win32', entries: [],
    disks: [{ path: 'C:\\', name: 'C 盘', totalGb: 500, freeGb: 250 }],
    quickPaths: [{ name: '用户目录', path: 'C:\\Users\\demo' }, { name: '默认工作区', path: 'C:\\Users\\demo\\AgentMeshWorkspaces' }],
  })
})

test('listHostFs reports the root filesystem on linux', async () => {
  const statfs = vi.fn(async () => gib(100))
  const result = await listHostFs({}, { platform: 'linux', statfs, homedir: '/home/demo' })
  expect(statfs).toHaveBeenCalledExactlyOnceWith('/')
  expect(result.ok).toBe(true)
  expect(result.disks).toEqual([{ path: '/', name: '根目录 (/)', totalGb: 100, freeGb: 50 }])
  expect(result.quickPaths).toEqual([{ name: '用户目录', path: '/home/demo' }, { name: '默认工作区', path: '/home/demo/AgentMeshWorkspaces' }])
  expect(result.entries).toEqual([])
})

test('listHostFs measures the real disk of this machine', async () => {
  const dir = await tempDir()
  const root = parse(dir).root
  const result = await listHostFs(undefined, { driveLetters: [root.slice(0, 1)], homedir: dir })
  expect(result.disks).toHaveLength(1)
  const [disk] = result.disks ?? []
  expect(disk?.path).toBe(root)
  expect(disk?.totalGb).toBeGreaterThan(0)
  expect(disk?.freeGb).toBeGreaterThanOrEqual(0)
  expect(result.quickPaths).toEqual([{ name: '用户目录', path: dir }, { name: '默认工作区', path: join(dir, 'AgentMeshWorkspaces') }])
  expect(result.platform).toBe(process.platform)
})

test('listHostFs lists only real sub-directories in natural order and skips system noise', async () => {
  const dir = await tempDir()
  for (const name of ['dir10', 'dir2', 'Alpha', '中文目录']) await mkdir(join(dir, name))
  for (const name of ['$RECYCLE.BIN', 'System Volume Information', 'Recovery', 'Config.Msi', 'MSOCache']) await mkdir(join(dir, name))
  await writeFile(join(dir, 'file.txt'), 'x')
  await makeSymlink(join(dir, 'Alpha'), join(dir, 'linked'))
  const result = await listHostFs({ path: dir })
  expect(result).toMatchObject({ ok: true, platform: process.platform, currentPath: dir, parentPath: dirname(dir), truncated: false })
  expect(result.entries).toEqual(['Alpha', 'dir2', 'dir10', '中文目录'].map(name => ({ name, path: join(dir, name) })))
  expect(result.disks?.length).toBeGreaterThan(0)
  expect(result.quickPaths?.length).toBe(2)
})

test('listHostFs caps entries at 200 and flags truncation', async () => {
  const dir = await tempDir()
  await Promise.all(Array.from({ length: 205 }, (_, index) => mkdir(join(dir, `folder-${String(index).padStart(3, '0')}`))))
  const result = await listHostFs({ path: dir })
  expect(result.truncated).toBe(true)
  expect(result.entries).toHaveLength(200)
  expect(result.entries?.[0]?.name).toBe('folder-000')
  expect(result.entries?.[199]?.name).toBe('folder-199')
})

test('listHostFs has no parent for a filesystem root', async () => {
  const result = await listHostFs({ path: parse(tmpdir()).root })
  expect(result.ok).toBe(true)
  expect(result.currentPath).toBe(parse(tmpdir()).root)
  expect(result.parentPath).toBeUndefined()
  expect(result.entries?.some(entry => NOISE.has(entry.name.toLowerCase()))).toBe(false)
})

test('listHostFs rejects traversal, relative, UNC, control-character, file and symlink paths', async () => {
  const dir = await tempDir()
  await writeFile(join(dir, 'file.txt'), 'x')
  await makeSymlink(dir, join(dir, 'link'))
  const invalid = [`${dir}${sep}..${sep}escape`, 'relative/dir', '\\\\srv\\share\\x', `${dir}\u0000x`, `${dir}\u0001`, 'x'.repeat(4097), '  ']
  for (const path of invalid) expect(await listHostFs({ path }), JSON.stringify(path)).toEqual({ ok: false, detail: expect.stringContaining('路径不合法') })
  expect(await listHostFs({ path: join(dir, 'file.txt') })).toMatchObject({ ok: false, detail: '目标路径不是目录。' })
  expect(await listHostFs({ path: join(dir, 'link') })).toMatchObject({ ok: false, detail: '目标路径是符号链接，拒绝浏览。' })
  expect(await listHostFs({ path: join(dir, 'missing') })).toMatchObject({ ok: false, detail: '目录不存在或无法访问。' })
  expect(await listHostFs({ path: join(dir, 'file.txt', 'nested') })).toMatchObject({ ok: false, detail: '目录不存在或无法访问。' })
  expect(await listHostFs({ path: 'C:\\Windows' }, { platform: 'linux' })).toMatchObject({ ok: false, detail: expect.stringContaining('路径不合法') })
})

test('ensureWorkspaceDir creates a sub-directory under a chosen parent and is idempotent', async () => {
  const dir = await tempDir()
  const path = join(dir, 'proj-a')
  expect(await ensureWorkspaceDir({ parentPath: dir, name: 'proj-a' })).toEqual({ ok: true, path, created: true, detail: '已新建工作目录。' })
  expect((await stat(path)).isDirectory()).toBe(true)
  expect(await ensureWorkspaceDir({ parentPath: `${dir}${sep}`, name: '  proj-a  ' })).toEqual({ ok: true, path, created: false, detail: '目录已存在，已自动选用。' })
})

test('ensureWorkspaceDir accepts a drive or filesystem root as the parent path', async () => {
  const root = isWindows ? 'C:\\' : '/'
  // The root itself passes validation; only the reserved device name stops the call before touching the disk.
  expect(await ensureWorkspaceDir({ parentPath: root, name: 'CON' })).toMatchObject({ ok: false, detail: expect.stringContaining('目录名称不合法') })
  expect(validateHostPath(root)).toBe(root)
})

test('ensureWorkspaceDir creates the project in the default workspace root', async () => {
  const home = await tempDir()
  const result = await ensureWorkspaceDir({ name: 'proj-b' }, { homedir: home })
  const path = join(home, 'AgentMeshWorkspaces', 'proj-b')
  expect(result).toEqual({ ok: true, path, created: true, detail: '已新建工作目录。' })
  expect((await stat(join(home, 'AgentMeshWorkspaces'))).isDirectory()).toBe(true)
  expect(await ensureWorkspaceDir({ name: 'proj-b' }, { workspacesRoot: join(home, 'AgentMeshWorkspaces') })).toEqual({ ok: true, path, created: false, detail: '目录已存在，已自动选用。' })
})

test('ensureWorkspaceDir recursively creates a full absolute path', async () => {
  const dir = await tempDir()
  const path = join(dir, 'level-1', 'level-2', 'proj-c')
  expect(await ensureWorkspaceDir({ path })).toEqual({ ok: true, path, created: true, detail: '已新建工作目录。' })
  expect((await stat(path)).isDirectory()).toBe(true)
  expect(await ensureWorkspaceDir({ path: `${path}${sep}` })).toEqual({ ok: true, path, created: false, detail: '目录已存在，已自动选用。' })
})

test('ensureWorkspaceDir rejects unsafe paths and names', async () => {
  const dir = await tempDir()
  const root = parse(dir).root
  const rejections: Array<[Parameters<typeof ensureWorkspaceDir>[0], string]> = [
    [{ parentPath: `${dir}${sep}..${sep}escape`, name: 'x' }, '路径不合法'],
    [{ parentPath: '\\\\srv\\share', name: 'x' }, '路径不合法'],
    [{ parentPath: 'relative', name: 'x' }, '路径不合法'],
    [{ parentPath: `${dir}\u0000x`, name: 'x' }, '路径不合法'],
    [{ parentPath: 'C:\\Windows', name: 'x' }, '路径不合法'],
    [{ path: `${dir}${sep}..${sep}escape` }, '路径不合法'],
    [{ path: 'relative/dir' }, '路径不合法'],
    [{ path: root }, '路径不合法'],
    [{ path: 'C:' }, '路径不合法'],
    [{ path: '\\\\srv\\share\\ws' }, '路径不合法'],
    [{ path: `${dir}\u0000x` }, '路径不合法'],
    [{ path: 'C:\\ws\\NUL' }, '路径不合法'],
    [{}, '请提供目录名称、父目录或完整路径。'],
    [{ path: 'C:\\ws', name: 'x' }, '不能同时指定'],
    [{ parentPath: '/home' }, '目录名称不合法'],
    [{ path: 'C:\\ws' }, '路径不合法'],
  ]
  for (const [request, detail] of rejections) {
    expect(await ensureWorkspaceDir(request, { platform: 'linux' }), JSON.stringify(request)).toMatchObject({ ok: false, detail: expect.stringContaining(detail) })
  }
  const native: Array<[Parameters<typeof ensureWorkspaceDir>[0], string]> = [
    [{ parentPath: `${dir}${sep}..${sep}escape`, name: 'x' }, '路径不合法'],
    [{ parentPath: '\\\\srv\\share', name: 'x' }, '路径不合法'],
    [{ parentPath: `${dir}\u0000x`, name: 'x' }, '路径不合法'],
    [{ path: `${dir}${sep}..${sep}escape` }, '路径不合法'],
    [{ path: 'relative/dir' }, '路径不合法'],
    [{ path: root }, '路径不合法'],
    [{ path: `${dir}\u0000x` }, '路径不合法'],
    [{}, '请提供目录名称、父目录或完整路径。'],
    [{ path: join(dir, 'a'), name: 'x' }, '不能同时指定'],
    [{ path: join(dir, 'a'), parentPath: dir }, '不能同时指定'],
  ]
  for (const [request, detail] of native) {
    expect(await ensureWorkspaceDir(request), JSON.stringify(request)).toMatchObject({ ok: false, detail: expect.stringContaining(detail) })
  }
  expect(await readdir(dir)).toEqual([])
})

test('ensureWorkspaceDir rejects reserved and malformed names', async () => {
  const dir = await tempDir()
  const names = ['.', '..', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'x.', '. ', '   ', 'a\u0000b', 'a\nb',
    'CON', 'con', 'PRN', 'AUX', 'NUL', 'nul.txt', 'COM1', 'com9.log', 'LPT1', 'LPT9', 'x'.repeat(81)]
  for (const name of names) {
    expect(await ensureWorkspaceDir({ parentPath: dir, name }), JSON.stringify(name)).toMatchObject({ ok: false, detail: expect.stringContaining('目录名称不合法') })
    expect(await ensureWorkspaceDir({ name }, { homedir: dir }), JSON.stringify(name)).toMatchObject({ ok: false, detail: expect.stringContaining('目录名称不合法') })
  }
  expect(await readdir(dir)).toEqual([])
})

test('ensureWorkspaceDir refuses symlinked or non-directory parents and targets', async () => {
  const dir = await tempDir()
  const file = join(dir, 'file.txt')
  await writeFile(file, 'x')
  await mkdir(join(dir, 'real'))
  await makeSymlink(join(dir, 'real'), join(dir, 'link'))
  expect(await ensureWorkspaceDir({ parentPath: file, name: 'x' })).toMatchObject({ ok: false, detail: expect.stringContaining('不是目录') })
  expect(await ensureWorkspaceDir({ parentPath: join(dir, 'link'), name: 'x' })).toMatchObject({ ok: false, detail: expect.stringContaining('父目录是符号链接') })
  expect(await ensureWorkspaceDir({ parentPath: join(dir, 'missing'), name: 'x' })).toMatchObject({ ok: false, detail: expect.stringContaining('父目录不存在') })
  expect(await ensureWorkspaceDir({ parentPath: dir, name: 'link' })).toMatchObject({ ok: false, detail: '目标路径是符号链接，拒绝作为工作目录。' })
  expect(await ensureWorkspaceDir({ parentPath: dir, name: 'file.txt' })).toMatchObject({ ok: false, detail: '目标路径已存在同名文件，无法创建为目录。' })
  expect(await ensureWorkspaceDir({ path: join(dir, 'link', 'child') })).toMatchObject({ ok: false, detail: expect.stringContaining('符号链接') })
  expect(await ensureWorkspaceDir({ path: join(dir, 'file.txt') })).toMatchObject({ ok: false, detail: '目标路径已存在同名文件，无法创建为目录。' })
  expect(await ensureWorkspaceDir({ path: join(dir, 'real') })).toMatchObject({ ok: true, created: false })
})

test('ensureWorkspaceDir refuses a symlinked or occupied default workspace root', async () => {
  const home = await tempDir()
  await mkdir(join(home, 'elsewhere'))
  await makeSymlink(join(home, 'elsewhere'), join(home, 'AgentMeshWorkspaces'))
  expect(await ensureWorkspaceDir({ name: 'proj' }, { homedir: home })).toMatchObject({ ok: false, detail: expect.stringContaining('默认工作区根目录是符号链接') })
  const occupied = await tempDir()
  await writeFile(join(occupied, 'AgentMeshWorkspaces'), 'x')
  expect(await ensureWorkspaceDir({ name: 'proj' }, { homedir: occupied })).toMatchObject({ ok: false, detail: expect.stringContaining('默认工作区根目录不是目录') })
})

test('a symbolic-link ancestor is refused before any listing or creation, even when the target itself is a real directory', async () => {
  const dir = await tempDir()
  await mkdir(join(dir, 'real'))
  await makeSymlink(join(dir, 'real'), join(dir, 'link'))
  // A real directory that is only reachable through the link: without the ancestor check it would be accepted.
  const throughLink = join(dir, 'link', 'inner')
  await mkdir(throughLink)
  const ancestorLink = expect.stringContaining('上级目录是符号链接')
  expect(await listHostFs({ path: throughLink })).toMatchObject({ ok: false, detail: ancestorLink })
  expect(await listHostFs({ path: join(throughLink, 'missing') })).toMatchObject({ ok: false, detail: ancestorLink })
  expect(await ensureWorkspaceDir({ parentPath: throughLink, name: 'proj' })).toMatchObject({ ok: false, detail: ancestorLink })
  expect(await ensureWorkspaceDir({ path: join(throughLink, 'nested', 'proj') })).toMatchObject({ ok: false, detail: ancestorLink })
  // A missing default workspace root hanging under a link ancestor is refused too.
  const home = await tempDir()
  await mkdir(join(home, 'elsewhere'))
  await makeSymlink(join(home, 'elsewhere'), join(home, 'linked'))
  expect(await ensureWorkspaceDir({ name: 'proj' }, { homedir: home, workspacesRoot: join(home, 'linked', 'AgentMeshWorkspaces') }))
    .toMatchObject({ ok: false, detail: ancestorLink })
  expect(await readdir(join(dir, 'real', 'inner'))).toEqual([])
  expect(await readdir(join(home, 'elsewhere'))).toEqual([])
})

test('Windows superscript digits count as reserved device names', async () => {
  const dir = await tempDir()
  for (const name of ['COM¹', 'LPT²', 'lpt³', 'com²', 'COM¹.txt']) {
    expect(validateHostPath(`C:\\ws\\${name}`, 'win32'), name).toBeUndefined()
    expect(validateHostPath(`C:\\${name}`, 'win32'), name).toBeUndefined()
    expect(await ensureWorkspaceDir({ path: `C:\\ws\\${name}` }, { platform: 'win32' }), name).toMatchObject({ ok: false, detail: expect.stringContaining('路径不合法') })
    expect(await ensureWorkspaceDir({ parentPath: dir, name }), name).toMatchObject({ ok: false, detail: expect.stringContaining('目录名称不合法') })
    expect(await ensureWorkspaceDir({ name }, { homedir: dir }), name).toMatchObject({ ok: false, detail: expect.stringContaining('目录名称不合法') })
  }
  expect(await readdir(dir)).toEqual([])
})

test('an aborted request never lists or creates anything', async () => {
  const dir = await tempDir()
  const aborted = AbortSignal.abort()
  const cancelled = { ok: false, detail: '请求已取消或超时，未创建目录。' }
  for (const request of [{ path: join(dir, 'level-1', 'level-2', 'proj') }, { parentPath: dir, name: 'proj' }, { name: 'proj' }]) {
    expect(await ensureWorkspaceDir(request, { homedir: dir, workspacesRoot: join(dir, 'root'), signal: aborted })).toEqual(cancelled)
  }
  expect(await readdir(dir)).toEqual([])
  expect(await listHostFs({ path: dir }, { signal: aborted })).toEqual({ ok: false, detail: '请求已取消或超时，未读取目录。' })
})

test('ensureWorkspaceDir re-checks the signal before every segment it would create', async () => {
  const dir = await tempDir()
  const level1 = join(dir, 'level-1')
  // Aborts the moment the first missing segment lands on disk, so only that one segment is ever created.
  const signal = { get aborted() { return existsSync(level1) } } as AbortSignal
  const request = { path: join(level1, 'level-2', 'proj') }
  expect(await ensureWorkspaceDir(request, { signal })).toEqual({ ok: false, detail: '请求已取消或超时，未创建目录。' })
  expect((await stat(level1)).isDirectory()).toBe(true)
  expect(await readdir(level1)).toEqual([])
  // The same request completes once nothing cancels it.
  expect(await ensureWorkspaceDir(request)).toMatchObject({ ok: true, created: true })
})
