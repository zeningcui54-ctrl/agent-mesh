import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { compareSemver, isTrustedAssetUrl, isTrustedGitHubUrl, parseGitHubRepo, parseSha256Sums, UpdateService, type UpdateFetch } from '../packages/hub-server/src/updater.js'

const directories: string[] = []

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), 'agent-mesh-update-'))
  directories.push(directory)
  return directory
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } })
}

interface TestAsset {
  name: string
  size: number
  browser_download_url: string
}

function asset(name: string, size: number, repo: string, tag: string): TestAsset {
  return { name, size, browser_download_url: `https://github.com/${repo}/releases/download/${tag}/${name}` }
}

function releasePayload(version: string, repo: string, assets: TestAsset[]) {
  return {
    tag_name: `v${version}`,
    name: `AgentMesh v${version}`,
    body: '## 本次更新\n- 修复若干细节',
    html_url: `https://github.com/${repo}/releases/tag/v${version}`,
    published_at: '2024-05-01T08:00:00Z',
    assets,
  }
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function waitForDownload(service: UpdateService, timeoutMs = 5000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (service.status().download.state !== 'downloading') return service.status()
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('下载未在预期时间内结束。')
}

beforeEach(() => {
  delete process.env.AGENT_MESH_UPDATE_REPO
})

afterEach(() => {
  while (directories.length > 0) {
    const directory = directories.pop()
    if (directory) rmSync(directory, { recursive: true, force: true })
  }
})

describe('compareSemver', () => {
  it('比较正式版本号', () => {
    expect(compareSemver('0.1.0', '0.1.0')).toBe(0)
    expect(compareSemver('0.2.0', '0.1.9')).toBe(1)
    expect(compareSemver('0.2.0', '0.10.0')).toBe(-1)
  })

  it('兼容 v 前缀', () => {
    expect(compareSemver('v0.1.0', '0.1.0')).toBe(0)
    expect(compareSemver('v0.1.1', 'v0.1.0')).toBe(1)
    expect(compareSemver('0.1.0', 'v0.2.0')).toBe(-1)
  })

  it('正式版本高于同号预发布版本', () => {
    expect(compareSemver('0.1.0', '0.1.0-beta.1')).toBe(1)
    expect(compareSemver('0.1.0-rc.1', '0.1.0')).toBe(-1)
    expect(compareSemver('0.1.0-beta.2', '0.1.0-beta.10')).toBe(-1)
    expect(compareSemver('0.1.0-alpha', '0.1.0-alpha')).toBe(0)
  })

  it('拒绝畸形版本并避免数字精度溢出', () => {
    expect(compareSemver('1.2', '1.2.0')).toBeNull()
    expect(compareSemver('1.2.3.4', '1.2.3')).toBeNull()
    expect(compareSemver('1.2.3-01', '1.2.3')).toBeNull()
    expect(compareSemver('1.0.0', '999999999999999999999.0.0')).toBe(-1)
  })
})

describe('parseGitHubRepo', () => {
  it('接受 owner/repo 形式', () => {
    expect(parseGitHubRepo('example/agent-mesh')).toBe('example/agent-mesh')
    expect(parseGitHubRepo('  example/agent-mesh  ')).toBe('example/agent-mesh')
  })

  it('接受完整仓库地址并去掉 .git 后缀', () => {
    expect(parseGitHubRepo('https://github.com/example/agent-mesh.git')).toBe('example/agent-mesh')
    expect(parseGitHubRepo('https://github.com/example/agent-mesh')).toBe('example/agent-mesh')
    expect(parseGitHubRepo({ url: 'https://github.com/example/agent-mesh' })).toBe('example/agent-mesh')
  })

  it('拒绝非法输入和点段', () => {
    expect(parseGitHubRepo('not a repo')).toBeUndefined()
    expect(parseGitHubRepo('example/agent-mesh/extra')).toBeUndefined()
    expect(parseGitHubRepo('https://git.example.com/example/agent-mesh')).toBeUndefined()
    expect(parseGitHubRepo('https://github.com/example/agent-mesh/extra')).toBeUndefined()
    expect(parseGitHubRepo('https://github.com/example/../evil')).toBeUndefined()
    expect(parseGitHubRepo('example/..')).toBeUndefined()
    expect(parseGitHubRepo('')).toBeUndefined()
    expect(parseGitHubRepo(undefined)).toBeUndefined()
    expect(parseGitHubRepo(42)).toBeUndefined()
    expect(parseGitHubRepo({})).toBeUndefined()
  })
})

describe('isTrustedGitHubUrl', () => {
  it('只接受 https、默认端口且不带用户信息的地址', () => {
    expect(isTrustedGitHubUrl('https://github.com/example/agent-mesh/releases/tag/v1', 'release')).toBe(true)
    expect(isTrustedGitHubUrl('http://github.com/example/agent-mesh', 'release')).toBe(false)
    expect(isTrustedGitHubUrl('https://user:secret@github.com/example/agent-mesh', 'release')).toBe(false)
    expect(isTrustedGitHubUrl('https://github.com:8443/example/agent-mesh', 'release')).toBe(false)
    expect(isTrustedGitHubUrl('https://git.example.com/example/agent-mesh', 'release')).toBe(false)
    expect(isTrustedGitHubUrl('not-a-url', 'release')).toBe(false)
  })

  it('分别约束 API、Release 与下载域', () => {
    expect(isTrustedGitHubUrl('https://api.github.com/repos/example/agent-mesh/releases/latest', 'api')).toBe(true)
    expect(isTrustedGitHubUrl('https://api.github.com/repos/example/agent-mesh/releases/latest', 'release')).toBe(false)
    expect(isTrustedGitHubUrl('https://github.com/example/agent-mesh/releases/download/v1/a.exe', 'download')).toBe(true)
    expect(isTrustedGitHubUrl('https://objects.githubusercontent.com/abc', 'download')).toBe(true)
    expect(isTrustedGitHubUrl('https://release-assets.githubusercontent.com/abc', 'download')).toBe(true)
    expect(isTrustedGitHubUrl('https://github-releases.githubusercontent.com/abc', 'download')).toBe(true)
    expect(isTrustedGitHubUrl('https://evil.example.com/a.exe', 'download')).toBe(false)
    expect(isTrustedGitHubUrl('https://objects.githubusercontent.com.evil.example.com/a.exe', 'download')).toBe(false)
  })

  it('资产地址必须绑定仓库与标签', () => {
    expect(isTrustedAssetUrl('https://github.com/example/agent-mesh/releases/download/v1/a.exe', 'example/agent-mesh', 'v1')).toBe(true)
    expect(isTrustedAssetUrl('https://github.com/example/agent-mesh/releases/download/v1/a.exe', 'other/agent-mesh', 'v1')).toBe(false)
    expect(isTrustedAssetUrl('https://github.com/example/agent-mesh/releases/download/v2/a.exe', 'example/agent-mesh', 'v1')).toBe(false)
  })
})

describe('parseSha256Sums', () => {
  const digest = 'a'.repeat(64)

  it('用原始资产名精确匹配并返回小写摘要', () => {
    const content = [
      `${'b'.repeat(64)}  Other.exe`,
      `${digest.toUpperCase()} *AgentMesh-0.2.0-Portable.exe`,
      '',
    ].join('\n')
    expect(parseSha256Sums(content, 'AgentMesh-0.2.0-Portable.exe')).toBe(digest)
    expect(parseSha256Sums(content, 'dist/AgentMesh-0.2.0-Portable.exe')).toBeUndefined()
    expect(parseSha256Sums(content, 'Missing.exe')).toBeUndefined()
    expect(parseSha256Sums('', 'AgentMesh-0.2.0-Portable.exe')).toBeUndefined()
  })

  it('同一文件出现不同摘要时视为歧义', () => {
    const content = `${'a'.repeat(64)}  A.exe\n${'b'.repeat(64)}  A.exe\n`
    expect(parseSha256Sums(content, 'A.exe')).toBeUndefined()
  })
})

describe('UpdateService.check', () => {
  it('发现新版本并解析资产与校验清单', async () => {
    const repo = 'example/agent-mesh'
    const calls: string[] = []
    let userAgent = ''
    const fetchImpl: UpdateFetch = async (url, init) => {
      calls.push(url)
      const headers = init.headers as Record<string, string>
      userAgent = headers['user-agent'] ?? ''
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset('AgentMesh-0.2.0-Portable.exe.blockmap', 32, repo, 'v0.2.0'),
          asset('AgentMesh-0.2.0-Portable.exe', 2048, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', 128, repo, 'v0.2.0'),
        ]))
      }
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: tempDir() })
    const status = await service.check({ force: true })
    expect(status.configured).toBe(true)
    expect(status.repoLocked).toBe(false)
    expect(status.checking).toBe(false)
    expect(status.hasUpdate).toBe(true)
    expect(status.latestVersion).toBe('0.2.0')
    expect(status.assetName).toBe('AgentMesh-0.2.0-Portable.exe')
    expect(status.assetSize).toBe(2048)
    expect(status.downloadUrl).toContain('AgentMesh-0.2.0-Portable.exe')
    expect(status.checksumUrl).toContain('SHA256SUMS.txt')
    expect(status.releaseUrl).toBe(`https://github.com/${repo}/releases/tag/v0.2.0`)
    expect(status.checkedAt).toBeTruthy()
    expect(userAgent).toBe('AgentMesh/0.1.0')
    expect(calls).toHaveLength(1)
    const cached = await service.check()
    expect(cached.hasUpdate).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('仓库尚未发布时给出中文提示', async () => {
    const fetchImpl: UpdateFetch = async () => jsonResponse({ message: 'Not Found' }, 404)
    const service = new UpdateService({ currentVersion: '0.1.0', repo: 'example/agent-mesh', fetchImpl, downloadDir: tempDir() })
    const status = await service.check({ force: true })
    expect(status.hasUpdate).toBe(false)
    expect(status.checking).toBe(false)
    expect(status.error).toContain('尚未发布')
  })

  it('未配置仓库时静默返回不发请求', async () => {
    const fetchImpl: UpdateFetch = async () => {
      throw new Error('不应发起网络请求')
    }
    const service = new UpdateService({ repo: undefined, fetchImpl })
    const status = await service.check()
    expect(status.configured).toBe(false)
    expect(status.checking).toBe(false)
    expect(status.hasUpdate).toBe(false)
    expect(status.error).toBeUndefined()
  })

  it('非法仓库地址返回 400', async () => {
    const fetchImpl: UpdateFetch = async () => jsonResponse({})
    const service = new UpdateService({ currentVersion: '0.1.0', repo: undefined, fetchImpl })
    await expect(service.check({ repo: 'not a repo' })).rejects.toThrow(/仓库地址/)
  })

  it('锁定仓库拒绝覆盖', async () => {
    process.env.AGENT_MESH_UPDATE_REPO = 'trusted/repo'
    const fetchImpl: UpdateFetch = async () => jsonResponse({})
    const service = new UpdateService({ currentVersion: '0.1.0', fetchImpl })
    expect(service.status().repo).toBe('trusted/repo')
    expect(service.status().repoLocked).toBe(true)
    await expect(service.check({ repo: 'other/repo' })).rejects.toThrow(/已固定/)
  })

  it('并发检查按仓库与代次隔离，旧结果不覆盖新仓库', async () => {
    const repoA = 'example/agent-mesh-a'
    const repoB = 'example/agent-mesh-b'
    const pendingA = deferred<Response>()
    const pendingB = deferred<Response>()
    const fetchImpl: UpdateFetch = async url => {
      if (url.includes(`/repos/${repoA}/releases/latest`)) return pendingA.promise
      if (url.includes(`/repos/${repoB}/releases/latest`)) return pendingB.promise
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo: undefined, fetchImpl, cacheMs: 0 })
    const first = service.check({ force: true, repo: repoA })
    const second = service.check({ force: true, repo: repoB })
    pendingB.resolve(jsonResponse(releasePayload('0.2.0', repoB, [])))
    const statusB = await second
    expect(statusB.repo).toBe(repoB)
    expect(statusB.latestVersion).toBe('0.2.0')
    pendingA.resolve(jsonResponse(releasePayload('0.3.0', repoA, [])))
    await first
    const final = service.status()
    expect(final.repo).toBe(repoB)
    expect(final.latestVersion).toBe('0.2.0')
  })

  it('请求超时会取消并返回错误', async () => {
    const fetchImpl: UpdateFetch = async (_url, init) => new Promise<Response>((_resolve, reject) => {
      const signal = init.signal
      if (!signal) return
      if (signal.aborted) reject(new Error('aborted'))
      signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
    })
    const service = new UpdateService({ currentVersion: '0.1.0', repo: 'example/agent-mesh', fetchImpl, requestTimeoutMs: 10, downloadDir: tempDir() })
    const status = await service.check({ force: true })
    expect(status.error).toContain('超时')
  })
})

describe('UpdateService.startDownload', () => {
  it('下载完成并通过 SHA-256 校验', async () => {
    const repo = 'example/agent-mesh'
    const payload = Buffer.from('agent-mesh portable payload '.repeat(48))
    const digest = createHash('sha256').update(payload).digest('hex')
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${digest}  ${assetName}\n`
    const directory = tempDir()
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, payload.byteLength, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith(assetName)) {
        return new Response(new Uint8Array(payload), { status: 200, headers: { 'content-length': String(payload.byteLength) } })
      }
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums, { status: 200 })
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    const started = service.startDownload()
    expect(started.download.state).toBe('downloading')
    const status = await waitForDownload(service)
    expect(status.download.state).toBe('downloaded')
    expect(status.download.savedPath).toBe(join(directory, assetName))
    expect(status.download.sha256).toBe(digest)
    expect(status.download.verified).toBe(true)
    expect(status.download.receivedBytes).toBe(payload.byteLength)
    expect(existsSync(join(directory, assetName))).toBe(true)
    expect(readdirSync(directory).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('缺少 SHA-256SUMS 时拒绝下载', async () => {
    const repo = 'example/agent-mesh'
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const directory = tempDir()
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [asset(assetName, 1024, repo, 'v0.2.0')]))
      }
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    const status = service.startDownload()
    expect(status.download.state).toBe('error')
    expect(status.download.error).toContain('SHA-256')
    expect(readdirSync(directory)).toEqual([])
  })

  it('校验清单缺少条目时拒绝下载', async () => {
    const repo = 'example/agent-mesh'
    const payload = Buffer.from('payload')
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${'0'.repeat(64)}  Other.exe\n`
    const directory = tempDir()
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, payload.byteLength, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums)
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    service.startDownload()
    const status = await waitForDownload(service)
    expect(status.download.state).toBe('error')
    expect(status.download.error).toContain('SHA-256')
    expect(readdirSync(directory)).toEqual([])
  })

  it('SHA-256 不匹配时删除临时文件并报错', async () => {
    const repo = 'example/agent-mesh'
    const payload = Buffer.from('tampered payload')
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${'0'.repeat(64)}  ${assetName}\n`
    const directory = tempDir()
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, payload.byteLength, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith(assetName)) return new Response(new Uint8Array(payload), { status: 200 })
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums, { status: 200 })
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    service.startDownload()
    const status = await waitForDownload(service)
    expect(status.download.state).toBe('error')
    expect(status.download.error).toContain('SHA-256')
    expect(status.download.verified).toBeUndefined()
    expect(readdirSync(directory)).toEqual([])
  })

  it('拦截跳转到非官方域名的重定向', async () => {
    const repo = 'example/agent-mesh'
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${'0'.repeat(64)}  ${assetName}\n`
    const directory = tempDir()
    let redirectTargets = 0
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, 1024, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums)
      if (url.includes('/releases/download/')) {
        redirectTargets += 1
        return new Response(null, { status: 302, headers: { location: 'https://evil.example.com/payload.exe' } })
      }
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    service.startDownload()
    const status = await waitForDownload(service)
    expect(redirectTargets).toBe(1)
    expect(status.download.state).toBe('error')
    expect(status.download.error).toContain('安全检查')
    expect(readdirSync(directory)).toEqual([])
  })

  it('校验清单响应体超限时取消并报错', async () => {
    const repo = 'example/agent-mesh'
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const huge = 'x'.repeat(70 * 1024)
    const directory = tempDir()
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, 1024, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', huge.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith('SHA256SUMS.txt')) return new Response(huge)
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    service.startDownload()
    const status = await waitForDownload(service)
    expect(status.download.state).toBe('error')
    expect(status.download.error).toContain('大小上限')
    expect(readdirSync(directory)).toEqual([])
  })

  it('目标文件已存在时不覆盖并自动重命名', async () => {
    const repo = 'example/agent-mesh'
    const payload = Buffer.from('agent-mesh portable payload')
    const digest = createHash('sha256').update(payload).digest('hex')
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${digest}  ${assetName}\n`
    const directory = tempDir()
    const original = Buffer.from('original')
    writeFileSync(join(directory, assetName), original)
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, payload.byteLength, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith(assetName)) return new Response(new Uint8Array(payload), { status: 200 })
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums)
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    service.startDownload()
    const status = await waitForDownload(service)
    expect(status.download.state).toBe('downloaded')
    expect(status.download.savedPath).toBe(join(directory, 'AgentMesh-0.2.0-Portable-1.exe'))
    expect(readFileSync(join(directory, assetName), 'utf8')).toBe(original.toString())
  })

  it('同名文件过多时进入错误状态并清理临时文件', async () => {
    const repo = 'example/agent-mesh'
    const payload = Buffer.from('agent-mesh portable payload')
    const digest = createHash('sha256').update(payload).digest('hex')
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${digest}  ${assetName}\n`
    const directory = tempDir()
    writeFileSync(join(directory, assetName), 'original')
    for (let index = 1; index <= 20; index += 1) writeFileSync(join(directory, `AgentMesh-0.2.0-Portable-${index}.exe`), 'original')
    const fetchImpl: UpdateFetch = async url => {
      if (url.endsWith('/releases/latest')) {
        return jsonResponse(releasePayload('0.2.0', repo, [
          asset(assetName, payload.byteLength, repo, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repo, 'v0.2.0'),
        ]))
      }
      if (url.endsWith(assetName)) return new Response(new Uint8Array(payload), { status: 200 })
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums)
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true })
    service.startDownload()
    const status = await waitForDownload(service)
    expect(status.download.state).toBe('error')
    expect(status.download.error).toContain('同名文件过多')
    expect(readdirSync(directory).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('切换仓库后旧下载不会回写新选择', async () => {
    const repoA = 'example/agent-mesh-a'
    const repoB = 'example/agent-mesh-b'
    const payload = Buffer.from('agent-mesh portable payload')
    const digest = createHash('sha256').update(payload).digest('hex')
    const assetName = 'AgentMesh-0.2.0-Portable.exe'
    const sums = `${digest}  ${assetName}\n`
    const directory = tempDir()
    const assetRequested = deferred<void>()
    const downloadResponse = deferred<Response>()
    const fetchImpl: UpdateFetch = async url => {
      if (url.includes(`/repos/${repoA}/releases/latest`)) {
        return jsonResponse(releasePayload('0.2.0', repoA, [
          asset(assetName, payload.byteLength, repoA, 'v0.2.0'),
          asset('SHA256SUMS.txt', sums.length, repoA, 'v0.2.0'),
        ]))
      }
      if (url.includes(`/repos/${repoB}/releases/latest`)) return jsonResponse(releasePayload('0.3.0', repoB, []))
      if (url.endsWith('SHA256SUMS.txt')) return new Response(sums)
      if (url.endsWith(assetName)) {
        assetRequested.resolve()
        return downloadResponse.promise
      }
      throw new Error(`未预期的请求：${url}`)
    }
    const service = new UpdateService({ currentVersion: '0.1.0', repo: undefined, fetchImpl, downloadDir: directory, cacheMs: 0 })
    await service.check({ force: true, repo: repoA })
    service.startDownload()
    await assetRequested.promise
    await service.check({ force: true, repo: repoB })
    expect(service.status().repo).toBe(repoB)
    expect(service.status().download.state).toBe('idle')
    downloadResponse.resolve(new Response(new Uint8Array(payload), { status: 200, headers: { 'content-length': String(payload.byteLength) } }))
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(service.status().download.state).toBe('idle')
    expect(readdirSync(directory).some(name => name.endsWith('.part'))).toBe(false)
  })
})
