import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, readFileSync } from 'node:fs'
import { copyFile, link, mkdir, open, rm, type FileHandle } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { HttpError } from './errors.js'

const UPDATE_REPO_ENV = 'AGENT_MESH_UPDATE_REPO'
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const API_HOSTS = new Set(['api.github.com'])
const RELEASE_HOSTS = new Set(['github.com'])
const DOWNLOAD_HOSTS = new Set(['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com', 'github-releases.githubusercontent.com'])
const MAX_API_BYTES = 1024 * 1024
const MAX_DOWNLOAD_BYTES = 500 * 1024 * 1024
const MAX_CHECKSUM_BYTES = 64 * 1024
const MAX_REDIRECTS = 5
const DEFAULT_CACHE_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 10_000
const DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000
const RELEASE_API = 'https://api.github.com/repos'

export type UpdateFetch = (url: string, init: RequestInit) => Promise<Response>
export type DownloadState = 'idle' | 'downloading' | 'downloaded' | 'error'

export interface UpdateDownload {
  state: DownloadState
  receivedBytes: number
  totalBytes?: number | undefined
  savedPath?: string | undefined
  sha256?: string | undefined
  verified?: boolean | undefined
  error?: string | undefined
  repo?: string | undefined
  version?: string | undefined
  assetName?: string | undefined
}

export interface UpdateStatus {
  currentVersion: string
  repo?: string | undefined
  repoLocked: boolean
  configured: boolean
  checking: boolean
  hasUpdate: boolean
  latestVersion?: string | undefined
  releaseName?: string | undefined
  releaseUrl?: string | undefined
  publishedAt?: string | undefined
  notes?: string | undefined
  assetName?: string | undefined
  assetSize?: number | undefined
  downloadUrl?: string | undefined
  checksumUrl?: string | undefined
  checkedAt?: string | undefined
  error?: string | undefined
  download: UpdateDownload
}

export interface UpdateServiceOptions {
  currentVersion?: string | undefined
  repo?: unknown
  fetchImpl?: UpdateFetch | undefined
  downloadDir?: string | undefined
  cacheMs?: number | undefined
  requestTimeoutMs?: number | undefined
  downloadTimeoutMs?: number | undefined
}

interface SemverParts {
  core: [bigint, bigint, bigint]
  pre: string[]
}

interface DownloadTask {
  id: string
  repo: string
  version: string
  tag: string
  assetName: string
  fileName: string
  url: string
  checksumUrl: string
  totalBytes?: number | undefined
  controller: AbortController
}

interface TrustedResponse {
  response: Response
  cleanup: () => void
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function readString(source: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = source?.[key]
  return typeof value === 'string' && value.trim() ? value : undefined
}

function readNumber(source: Record<string, unknown> | undefined, key: string): number | undefined {
  const value = source?.[key]
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

function safeFileName(raw: string): string {
  const flattened = raw.replace(/\\/g, '/')
  const cleaned = basename(flattened).replace(/[^A-Za-z0-9._-]/g, '_').replace(/^[.]+/, '')
  return cleaned || 'AgentMesh-update.exe'
}

function cloneStatus(status: UpdateStatus): UpdateStatus {
  return { ...status, download: { ...status.download } }
}

function isValidRepoSegment(segment: string): boolean {
  return segment.length > 0 && segment !== '.' && segment !== '..' && /^[A-Za-z0-9_.-]+$/.test(segment)
}

function isValidRepo(repo: string): boolean {
  if (!REPO_PATTERN.test(repo)) return false
  const parts = repo.split('/')
  return parts.length === 2 && parts.every(part => part !== undefined && isValidRepoSegment(part))
}

export function parseGitHubRepo(raw: unknown): string | undefined {
  let text: string | undefined
  if (typeof raw === 'string') text = raw
  else {
    const record = asRecord(raw)
    const url = record?.url
    if (typeof url === 'string') text = url
  }
  if (typeof text !== 'string') return undefined
  let candidate = text.trim()
  if (!candidate) return undefined
  if (/^https?:\/\//i.test(candidate)) {
    let parsed: URL
    try {
      parsed = new URL(candidate)
    } catch {
      return undefined
    }
    if (parsed.hostname.toLowerCase() !== 'github.com') return undefined
    if (parsed.username || parsed.password) return undefined
    if (parsed.port !== '') return undefined
    const segments = parsed.pathname.split('/').filter(part => part.length > 0)
    if (segments.length !== 2) return undefined
    const owner = segments[0]
    const name = segments[1]
    if (!owner || !name) return undefined
    candidate = `${owner}/${name}`
  } else if (/^github\.com\//i.test(candidate)) {
    candidate = candidate.slice('github.com/'.length)
  }
  candidate = candidate.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '').replace(/\/+$/, '')
  return isValidRepo(candidate) ? candidate : undefined
}

function parseSemver(raw: string): SemverParts | undefined {
  if (typeof raw !== 'string') return undefined
  let text = raw.trim()
  if (!text) return undefined
  if (text[0] === 'v' || text[0] === 'V') text = text.slice(1)
  const plus = text.indexOf('+')
  if (plus >= 0) text = text.slice(0, plus)
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(text)
  if (!match) return undefined
  const major = match[1]
  const minor = match[2]
  const patch = match[3]
  const preText = match[4] ?? ''
  if (!major || !minor || !patch) return undefined
  const pre = preText ? preText.split('.') : []
  for (const part of pre) {
    if (!part || !/^[0-9A-Za-z-]+$/.test(part)) return undefined
    if (/^\d+$/.test(part) && part.length > 1 && part[0] === '0') return undefined
  }
  return { core: [BigInt(major), BigInt(minor), BigInt(patch)], pre }
}

export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const left = parseSemver(a)
  const right = parseSemver(b)
  if (!left || !right) return null
  for (let index = 0; index < 3; index += 1) {
    const l = left.core[index]
    const r = right.core[index]
    if (l === undefined || r === undefined) return null
    if (l !== r) return l < r ? -1 : 1
  }
  if (left.pre.length === 0 && right.pre.length === 0) return 0
  if (left.pre.length === 0) return 1
  if (right.pre.length === 0) return -1
  const preLength = Math.max(left.pre.length, right.pre.length)
  for (let index = 0; index < preLength; index += 1) {
    const l = left.pre[index]
    const r = right.pre[index]
    if (l === undefined) return -1
    if (r === undefined) return 1
    const lNumeric = /^\d+$/.test(l)
    const rNumeric = /^\d+$/.test(r)
    if (lNumeric && rNumeric) {
      const ln = BigInt(l)
      const rn = BigInt(r)
      if (ln !== rn) return ln < rn ? -1 : 1
      continue
    }
    if (lNumeric) return -1
    if (rNumeric) return 1
    if (l !== r) return l < r ? -1 : 1
  }
  return 0
}

export function isTrustedGitHubUrl(raw: string, kind: 'api' | 'release' | 'download'): boolean {
  if (typeof raw !== 'string' || raw.length === 0) return false
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  if (url.port !== '') return false
  if (url.username || url.password) return false
  const pathSegments = url.pathname.split('/')
  if (pathSegments.some(part => part === '.' || part === '..')) return false
  const hosts = kind === 'api' ? API_HOSTS : kind === 'release' ? RELEASE_HOSTS : DOWNLOAD_HOSTS
  return hosts.has(url.hostname.toLowerCase())
}

export function isTrustedAssetUrl(raw: string, repo: string, tag?: string): boolean {
  if (!isTrustedGitHubUrl(raw, 'download')) return false
  try {
    const url = new URL(raw)
    const prefix = `/${repo}/releases/download/`
    if (!url.pathname.startsWith(prefix)) return false
    if (tag !== undefined) return url.pathname.startsWith(`${prefix}${tag}/`)
    return true
  } catch {
    return false
  }
}

function isTrustedReleaseUrl(raw: string, repo: string, tag: string): boolean {
  if (!isTrustedGitHubUrl(raw, 'release')) return false
  try {
    const url = new URL(raw)
    const prefix = `/${repo}/releases/tag/`
    return url.pathname.startsWith(`${prefix}${tag}`)
  } catch {
    return false
  }
}

export function parseSha256Sums(content: string, rawAssetName: string): string | undefined {
  if (typeof content !== 'string' || !content) return undefined
  const target = rawAssetName.trim()
  if (!target) return undefined
  let found: string | undefined
  for (const line of content.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(trimmed)
    if (!match) continue
    const hash = match[1]
    const name = match[2]
    if (!hash || !name) continue
    if (name.trim() !== target) continue
    const lower = hash.toLowerCase()
    if (found !== undefined && found !== lower) return undefined
    found = lower
  }
  return found
}

function readManifest(): Record<string, unknown> | undefined {
  let directory: string
  try {
    directory = dirname(fileURLToPath(import.meta.url))
  } catch {
    return undefined
  }
  for (const relative of ['../../../package.json', '../../package.json']) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(directory, relative), 'utf8'))
      const record = asRecord(parsed)
      if (record && typeof record.version === 'string') return record
    } catch {
      /* 继续尝试下一个候选清单。 */
    }
  }
  return undefined
}

function pickWindowsAsset(assets: Record<string, unknown>[]): Record<string, unknown> | undefined {
  const candidates = assets.filter(entry => {
    const name = readString(entry, 'name')
    if (!name) return false
    const lower = name.toLowerCase()
    if (lower.endsWith('.blockmap')) return false
    return lower.endsWith('.exe')
  })
  const portable = candidates.find(entry => /portable/i.test(readString(entry, 'name') ?? ''))
  return portable ?? candidates[0]
}

function pickChecksumAsset(assets: Record<string, unknown>[]): Record<string, unknown> | undefined {
  return assets.find(entry => {
    const name = readString(entry, 'name')
    return name ? /^sha256sums(\.txt)?$/i.test(name.trim()) : false
  })
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < chunk.byteLength) {
    const result = await handle.write(chunk, offset, chunk.byteLength - offset, null)
    if (result.bytesWritten <= 0) throw new Error('写入临时文件失败。')
    offset += result.bytesWritten
  }
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) throw new Error('响应缺少可读取的响应体。')
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      const value = chunk.value
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error('响应体超过允许的大小上限，已中止。')
      }
      chunks.push(value)
    }
  } finally {
    try { reader.releaseLock() } catch { /* 忽略释放失败。 */ }
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

function parseFileName(fileName: string): { stem: string; ext: string } {
  const ext = extname(fileName)
  const stem = ext ? fileName.slice(0, fileName.length - ext.length) : fileName
  return { stem, ext }
}

async function publishNoOverwrite(partPath: string, directory: string, fileName: string): Promise<string> {
  const { stem, ext } = parseFileName(fileName)
  for (let attempt = 0; attempt <= 20; attempt += 1) {
    const candidate = attempt === 0 ? fileName : `${stem}-${attempt}${ext}`
    const targetPath = join(directory, candidate)
    try {
      await link(partPath, targetPath)
      await rm(partPath, { force: true })
      return targetPath
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EEXIST') continue
      if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'EOPNOTSUPP' || code === 'ENOSYS') {
        try {
          await copyFile(partPath, targetPath, fsConstants.COPYFILE_EXCL)
          await rm(partPath, { force: true })
          return targetPath
        } catch (copyError) {
          if ((copyError as NodeJS.ErrnoException).code === 'EEXIST') continue
          throw copyError
        }
      }
      throw error
    }
  }
  throw new Error('目标目录中同名文件过多，无法保存安装包。')
}

export class UpdateService {
  private snapshot: UpdateStatus
  private readonly fetchImpl: UpdateFetch
  private readonly cacheMs: number
  private readonly downloadDir: string | undefined
  private readonly pinnedRepo: string | undefined
  private readonly requestTimeoutMs: number
  private readonly downloadTimeoutMs: number
  private checkedAtMs = 0
  private checkedRepo: string | undefined = undefined
  private checkSeq = 0
  private activeDownload: DownloadTask | undefined
  private releaseTag: string | undefined

  constructor(options: UpdateServiceOptions = {}) {
    const manifest = readManifest()
    const manifestRepo = parseGitHubRepo(manifest?.repository)
    const envRepo = parseGitHubRepo(process.env[UPDATE_REPO_ENV])
    const hasOptionRepo = Object.prototype.hasOwnProperty.call(options, 'repo')
    const optionRepo = hasOptionRepo ? parseGitHubRepo(options.repo) : undefined
    const manifestRepoForDefault = hasOptionRepo ? undefined : manifestRepo
    this.pinnedRepo = envRepo ?? (optionRepo ? undefined : manifestRepoForDefault)
    const repo = this.pinnedRepo ?? optionRepo ?? manifestRepoForDefault
    const currentVersion = options.currentVersion?.trim() || readString(manifest, 'version') || '0.0.0'
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init))
    this.cacheMs = typeof options.cacheMs === 'number' && options.cacheMs >= 0 ? options.cacheMs : DEFAULT_CACHE_MS
    this.downloadDir = options.downloadDir
    this.requestTimeoutMs = typeof options.requestTimeoutMs === 'number' && options.requestTimeoutMs > 0 ? options.requestTimeoutMs : REQUEST_TIMEOUT_MS
    this.downloadTimeoutMs = typeof options.downloadTimeoutMs === 'number' && options.downloadTimeoutMs > 0 ? options.downloadTimeoutMs : DOWNLOAD_TIMEOUT_MS
    this.snapshot = {
      currentVersion,
      repo,
      repoLocked: Boolean(this.pinnedRepo),
      configured: Boolean(repo),
      checking: false,
      hasUpdate: false,
      download: { state: 'idle', receivedBytes: 0 },
    }
  }

  status(): UpdateStatus {
    return cloneStatus(this.snapshot)
  }

  async check(options: { force?: boolean | undefined; repo?: string | undefined } = {}): Promise<UpdateStatus> {
    const requested = typeof options.repo === 'string' ? options.repo.trim() : ''
    if (requested) {
      const parsed = parseGitHubRepo(requested)
      if (!parsed) throw new HttpError(400, '仓库地址格式不正确，请填写 owner/repo 形式的 GitHub 仓库。')
      if (this.pinnedRepo && parsed.toLowerCase() !== this.pinnedRepo.toLowerCase()) {
        throw new HttpError(403, '更新仓库已固定，禁止修改。')
      }
      this.applyRepo(parsed)
    }
    if (!this.snapshot.repo) {
      this.snapshot.configured = false
      this.snapshot.checking = false
      return this.status()
    }
    this.snapshot.configured = true
    const cacheFresh = this.checkedAtMs > 0 && this.checkedRepo === this.snapshot.repo && Date.now() - this.checkedAtMs < this.cacheMs
    if (options.force !== true && cacheFresh) return this.status()
    const targetRepo = this.snapshot.repo
    const seq = ++this.checkSeq
    this.snapshot.checking = true
    this.snapshot.error = undefined
    let failure: string | undefined
    try {
      const trusted = await this.fetchTrusted(`${RELEASE_API}/${targetRepo}/releases/latest`, 'api', {
        accept: 'application/vnd.github+json',
        timeoutMs: this.requestTimeoutMs,
      })
      try {
        const response = trusted.response
        if (response.status === 404) {
          if (response.body) await response.body.cancel().catch(() => undefined)
          failure = '该仓库尚未发布任何 Release。'
        } else if (!response.ok) {
          if (response.body) await response.body.cancel().catch(() => undefined)
          failure = `更新服务返回 HTTP ${response.status}。`
        } else {
          const bytes = await readBoundedBytes(response, MAX_API_BYTES)
          const payload: unknown = JSON.parse(new TextDecoder().decode(bytes))
          this.applyRelease(payload, targetRepo)
        }
      } finally {
        trusted.cleanup()
      }
    } catch (error) {
      failure = error instanceof Error && error.message ? error.message : '检查更新失败，请稍后再试。'
    }
    if (seq !== this.checkSeq || this.snapshot.repo !== targetRepo) return this.status()
    this.snapshot.checking = false
    if (failure) {
      this.snapshot.hasUpdate = false
      this.snapshot.latestVersion = undefined
      this.snapshot.releaseName = undefined
      this.snapshot.releaseUrl = undefined
      this.snapshot.publishedAt = undefined
      this.snapshot.notes = undefined
      this.snapshot.assetName = undefined
      this.snapshot.assetSize = undefined
      this.snapshot.downloadUrl = undefined
      this.snapshot.checksumUrl = undefined
      this.releaseTag = undefined
      this.snapshot.error = failure
    } else {
      this.markChecked(targetRepo)
    }
    return this.status()
  }

  startDownload(): UpdateStatus {
    const downloadUrl = this.snapshot.downloadUrl
    const assetName = this.snapshot.assetName
    const repo = this.snapshot.repo
    const version = this.snapshot.latestVersion
    const tag = this.releaseTag
    if (!downloadUrl || !assetName || !repo || !version || !tag || !isTrustedAssetUrl(downloadUrl, repo, tag)) {
      throw new HttpError(400, '请先检查并发现可下载的新版本。')
    }
    if (this.snapshot.download.state === 'downloading') return this.status()
    const checksumUrl = this.snapshot.checksumUrl
    if (!checksumUrl || !isTrustedAssetUrl(checksumUrl, repo, tag)) {
      this.activeDownload = undefined
      this.snapshot.download = {
        state: 'error',
        receivedBytes: 0,
        totalBytes: this.snapshot.assetSize,
        repo,
        version,
        assetName,
        error: '发布缺少可信的 SHA-256 校验清单，已拒绝下载。',
      }
      return this.status()
    }
    const fileName = safeFileName(assetName)
    const task: DownloadTask = {
      id: randomUUID(),
      repo,
      version,
      tag,
      assetName,
      fileName,
      url: downloadUrl,
      checksumUrl,
      totalBytes: this.snapshot.assetSize,
      controller: new AbortController(),
    }
    this.activeDownload = task
    this.snapshot.download = { state: 'downloading', receivedBytes: 0, totalBytes: task.totalBytes, repo, version, assetName }
    void this.runDownload(task)
    return this.status()
  }

  private applyRepo(repo: string) {
    if (this.snapshot.repo === repo) return
    this.checkSeq += 1
    if (this.activeDownload) {
      this.activeDownload.controller.abort()
      this.activeDownload = undefined
    }
    this.snapshot.repo = repo
    this.snapshot.configured = true
    this.snapshot.latestVersion = undefined
    this.snapshot.releaseName = undefined
    this.snapshot.releaseUrl = undefined
    this.snapshot.publishedAt = undefined
    this.snapshot.notes = undefined
    this.snapshot.assetName = undefined
    this.snapshot.assetSize = undefined
    this.snapshot.downloadUrl = undefined
    this.snapshot.checksumUrl = undefined
    this.snapshot.hasUpdate = false
    this.snapshot.error = undefined
    this.snapshot.checkedAt = undefined
    this.snapshot.download = { state: 'idle', receivedBytes: 0 }
    this.releaseTag = undefined
    this.checkedAtMs = 0
    this.checkedRepo = undefined
  }

  private markChecked(repo: string) {
    if (this.snapshot.repo !== repo) return
    const stamp = Date.now()
    this.snapshot.checkedAt = new Date(stamp).toISOString()
    this.checkedAtMs = stamp
    this.checkedRepo = repo
  }

  private applyRelease(payload: unknown, targetRepo: string) {
    if (this.snapshot.repo !== targetRepo) return
    const release = asRecord(payload)
    if (!release) throw new Error('更新服务返回了无法识别的数据。')
    const tag = readString(release, 'tag_name') ?? readString(release, 'name') ?? ''
    const latestVersion = tag.replace(/^[vV]/, '').trim()
    if (!parseSemver(latestVersion)) throw new Error('更新服务返回了非法版本号。')
    const rawAssets = Array.isArray(release.assets) ? release.assets : []
    const assets = rawAssets
      .map(entry => asRecord(entry))
      .filter((entry): entry is Record<string, unknown> => Boolean(entry))
    const asset = pickWindowsAsset(assets)
    const checksum = pickChecksumAsset(assets)
    const releaseUrl = readString(release, 'html_url')
    const downloadUrl = readString(asset, 'browser_download_url')
    const checksumUrl = readString(checksum, 'browser_download_url')
    const hasVersionUpdate = compareSemver(latestVersion, this.snapshot.currentVersion) === 1
    const previousVersion = this.snapshot.latestVersion
    const previousAsset = this.snapshot.assetName
    this.snapshot.latestVersion = latestVersion
    this.snapshot.releaseName = readString(release, 'name') ?? `v${latestVersion}`
    this.snapshot.releaseUrl = releaseUrl && isTrustedReleaseUrl(releaseUrl, targetRepo, tag) ? releaseUrl : undefined
    this.snapshot.publishedAt = readString(release, 'published_at')
    this.snapshot.notes = readString(release, 'body')
    this.snapshot.hasUpdate = hasVersionUpdate
    this.snapshot.assetName = hasVersionUpdate ? readString(asset, 'name') : undefined
    this.snapshot.assetSize = hasVersionUpdate ? readNumber(asset, 'size') : undefined
    this.snapshot.downloadUrl = hasVersionUpdate && downloadUrl && isTrustedAssetUrl(downloadUrl, targetRepo, tag) ? downloadUrl : undefined
    this.snapshot.checksumUrl = hasVersionUpdate && checksumUrl && isTrustedAssetUrl(checksumUrl, targetRepo, tag) ? checksumUrl : undefined
    this.releaseTag = hasVersionUpdate ? tag : undefined
    if (previousVersion !== latestVersion || previousAsset !== this.snapshot.assetName) {
      if (this.activeDownload) {
        this.activeDownload.controller.abort()
        this.activeDownload = undefined
      }
      this.snapshot.download = { state: 'idle', receivedBytes: 0 }
    }
  }

  private async fetchTrusted(rawUrl: string, kind: 'api' | 'release' | 'download', options: { accept?: string | undefined; timeoutMs?: number | undefined; maxRedirects?: number | undefined; signal?: AbortSignal | undefined } = {}): Promise<TrustedResponse> {
    const controller = new AbortController()
    const abortFromParent = () => controller.abort()
    if (options.signal) {
      if (options.signal.aborted) controller.abort()
      else options.signal.addEventListener('abort', abortFromParent, { once: true })
    }
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let cleaned = false
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      clearTimeout(timer)
      if (options.signal) options.signal.removeEventListener('abort', abortFromParent)
    }
    try {
      let current = rawUrl
      const maxRedirects = options.maxRedirects ?? MAX_REDIRECTS
      for (let hop = 0; hop <= maxRedirects; hop += 1) {
        if (!isTrustedGitHubUrl(current, kind)) throw new Error('更新地址未通过安全检查，已中止。')
        const headers: Record<string, string> = { 'user-agent': `AgentMesh/${this.snapshot.currentVersion}` }
        if (options.accept) headers.accept = options.accept
        const response = await this.fetchImpl(current, { signal: controller.signal, redirect: 'manual', headers })
        if (response.status >= 300 && response.status < 400) {
          if (response.body) await response.body.cancel().catch(() => undefined)
          const location = response.headers.get('location')
          if (!location) throw new Error('重定向缺少目标地址，已中止。')
          current = new URL(location, current).toString()
          continue
        }
        if (!response.ok) {
          if (kind === 'api' && response.status === 404) return { response, cleanup }
          if (response.body) await response.body.cancel().catch(() => undefined)
          cleanup()
          throw new Error(`更新服务返回 HTTP ${response.status}。`)
        }
        return { response, cleanup }
      }
      throw new Error('重定向次数过多，已中止。')
    } catch (error) {
      cleanup()
      if (controller.signal.aborted) throw new Error(options.signal?.aborted ? '请求已取消，已中止。' : '请求超时，已中止。')
      throw error
    }
  }

  private async fetchChecksum(url: string, repo: string, tag: string, assetName: string): Promise<string | undefined> {
    if (!isTrustedAssetUrl(url, repo, tag)) throw new Error('校验清单地址未通过安全检查，已中止。')
    const trusted = await this.fetchTrusted(url, 'download', { timeoutMs: this.requestTimeoutMs })
    try {
      const bytes = await readBoundedBytes(trusted.response, MAX_CHECKSUM_BYTES)
      return parseSha256Sums(new TextDecoder().decode(bytes), assetName)
    } finally {
      trusted.cleanup()
    }
  }

  private async resolveDownloadDir(): Promise<string> {
    const preferred = this.downloadDir ?? join(homedir(), 'Downloads')
    for (const directory of [preferred, tmpdir()]) {
      try {
        await mkdir(directory, { recursive: true })
        return directory
      } catch {
        /* 尝试下一个候选目录。 */
      }
    }
    return tmpdir()
  }

  private commitProgress(task: DownloadTask, receivedBytes: number, totalBytes?: number | undefined): void {
    if (this.activeDownload !== task) return
    this.snapshot.download = {
      ...this.snapshot.download,
      state: 'downloading',
      receivedBytes,
      totalBytes,
      repo: task.repo,
      version: task.version,
      assetName: task.assetName,
    }
  }

  private commitDownload(task: DownloadTask, next: UpdateDownload): void {
    if (this.activeDownload !== task) return
    this.activeDownload = undefined
    this.snapshot.download = { ...next, repo: task.repo, version: task.version, assetName: task.assetName }
  }

  private async runDownload(task: DownloadTask): Promise<void> {
    let received = 0
    let totalBytes = task.totalBytes
    let handle: FileHandle | undefined
    let partPath: string | undefined
    let savedPath: string | undefined
    let digest: string | undefined
    let verified = false
    let errorMessage: string | undefined
    try {
      const directory = await this.resolveDownloadDir()
      const expected = await this.fetchChecksum(task.checksumUrl, task.repo, task.tag, task.assetName)
      if (!expected) throw new Error('未在 SHA-256 校验清单中找到安装包摘要，已中止。')
      const tempPath = join(directory, `.agentmesh-${randomUUID()}.part`)
      partPath = tempPath
      const fileHandle = await open(tempPath, 'wx')
      handle = fileHandle
      const trusted = await this.fetchTrusted(task.url, 'download', { timeoutMs: this.downloadTimeoutMs, signal: task.controller.signal })
      try {
        const response = trusted.response
        const headerLength = Number(response.headers.get('content-length') ?? '')
        if (Number.isFinite(headerLength) && headerLength > 0) {
          if (headerLength > MAX_DOWNLOAD_BYTES) throw new Error('安装包体积超过 500 MB 上限，已中止。')
          totalBytes = headerLength
        }
        this.commitProgress(task, 0, totalBytes)
        const reader = response.body?.getReader()
        if (!reader) throw new Error('下载响应缺少可读取的响应体，已中止。')
        const hash = createHash('sha256')
        try {
          for (;;) {
            if (task.controller.signal.aborted) throw new Error('下载已取消。')
            const chunk = await reader.read()
            if (chunk.done) break
            const value = chunk.value
            if (!value || value.byteLength === 0) continue
            if (task.controller.signal.aborted) throw new Error('下载已取消。')
            received += value.byteLength
            if (received > MAX_DOWNLOAD_BYTES) {
              await reader.cancel().catch(() => undefined)
              throw new Error('安装包体积超过 500 MB 上限，已中止。')
            }
            hash.update(value)
            await writeAll(fileHandle, value)
            this.commitProgress(task, received, totalBytes)
          }
        } finally {
          try { reader.releaseLock() } catch { /* 忽略释放失败。 */ }
        }
        await fileHandle.close()
        handle = undefined
        digest = hash.digest('hex')
        if (expected !== digest) throw new Error('安装包 SHA-256 校验失败，已中止并删除临时文件。')
        verified = true
        const targetPath = await publishNoOverwrite(tempPath, directory, task.fileName)
        partPath = undefined
        savedPath = targetPath
      } finally {
        trusted.cleanup()
      }
    } catch (error) {
      errorMessage = error instanceof Error && error.message ? error.message : '下载失败，请稍后再试。'
    } finally {
      if (handle) {
        try { await handle.close() } catch { errorMessage ??= '关闭临时文件失败，已中止。' }
      }
      if (partPath) {
        try { await rm(partPath, { force: true }) } catch { errorMessage ??= '清理临时文件失败，已中止。' }
      }
    }
    if (savedPath && !errorMessage) {
      this.commitDownload(task, { state: 'downloaded', receivedBytes: received, totalBytes, savedPath, sha256: digest, verified })
    } else {
      this.commitDownload(task, { state: 'error', receivedBytes: received, totalBytes, error: errorMessage ?? '下载失败，请稍后再试。' })
    }
  }
}
