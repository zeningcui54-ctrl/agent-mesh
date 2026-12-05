#!/usr/bin/env node
// Assembles packages/desktop/stage as a self-contained electron app directory.
// Layout mirrors the repository on purpose: hub-server resolves node-agent,
// shared and web-ui via relative paths in bootstrap.ts and express.static.
import { copyFile, cp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const desktopDir = resolve(here, '..')
const root = resolve(desktopDir, '../..')
const stage = join(desktopDir, 'stage')

async function sizeOf(path) {
  const info = await stat(path)
  if (!info.isDirectory()) return info.size
  let total = 0
  for (const entry of await readdir(path, { withFileTypes: true })) {
    total += await sizeOf(join(path, entry.name))
  }
  return total
}

async function copyJsTree(source, target) {
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await copyJsTree(from, to)
    else if (entry.name.endsWith('.js')) await copyFile(from, to)
  }
}

async function copyTree(source, target, skip = new Set()) {
  await mkdir(target, { recursive: true })
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) await copyTree(from, to, skip)
    else await copyFile(from, to)
  }
}

async function copyPackage(name) {
  const source = join(root, 'packages', name)
  const target = join(stage, 'packages', name)
  if (!existsSync(join(source, 'dist'))) throw new Error(`Missing ${name}/dist. Run npm run build first.`)
  await mkdir(target, { recursive: true })
  await copyFile(join(source, 'package.json'), join(target, 'package.json'))
  await copyJsTree(join(source, 'dist'), join(target, 'dist'))
  if (name === 'node-agent' && existsSync(join(source, 'amesh-node.mjs'))) {
    await copyFile(join(source, 'amesh-node.mjs'), join(target, 'amesh-node.mjs'))
  }
}

function locateModule(name) {
  const segments = name.split('/')
  const candidates = [
    join(root, 'node_modules', ...segments),
    join(root, 'packages', 'hub-server', 'node_modules', ...segments),
    join(root, 'packages', 'node-agent', 'node_modules', ...segments),
  ]
  return candidates.find(candidate => existsSync(join(candidate, 'package.json')))
}

async function copyProductionClosure(entries) {
  const sources = new Map()
  const visit = async name => {
    if (sources.has(name)) return
    const source = locateModule(name)
    if (!source) throw new Error(`Production dependency "${name}" is not installed at the repository root.`)
    sources.set(name, source)
    const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
    for (const dependency of Object.keys(manifest.dependencies ?? {})) await visit(dependency)
  }
  for (const entry of entries) await visit(entry)
  for (const [name, source] of sources) {
    await copyTree(source, join(stage, 'node_modules', ...name.split('/')), new Set(['node_modules', '.bin']))
  }
  return [...sources.keys()]
}

async function writeStageManifest() {
  const rootManifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
  const electronVersion = JSON.parse(await readFile(join(root, 'node_modules', 'electron', 'package.json'), 'utf8')).version
  const expressVersion = JSON.parse(await readFile(join(root, 'node_modules', 'express', 'package.json'), 'utf8')).version
  const wsVersion = JSON.parse(await readFile(join(root, 'node_modules', 'ws', 'package.json'), 'utf8')).version
  const manifest = {
    name: 'agent-mesh-desktop',
    productName: 'AgentMesh',
    version: rootManifest.version,
    description: 'AgentMesh — 多 Agent 协调工作台',
    author: { name: 'AgentMesh' },
    license: 'UNLICENSED',
    private: true,
    type: 'module',
    main: 'main.js',
    dependencies: {
      '@agent-mesh/shared': '0.1.0',
      '@agent-mesh/node-agent': '0.1.0',
      express: expressVersion,
      ws: wsVersion,
    },
    devDependencies: { electron: electronVersion },
  }
  if (rootManifest.repository) manifest.repository = rootManifest.repository
  await writeFile(join(stage, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`)
  return manifest
}

function assertFile(path, label) {
  if (!existsSync(path)) throw new Error(`Stage validation failed: ${label} missing at ${path}`)
}

const forbidden = ['vitest', 'typescript', 'vite', 'electron', 'electron-builder', '@types', 'tsx']

await rm(stage, { recursive: true, force: true })
await mkdir(join(stage, 'packages'), { recursive: true })
await mkdir(join(stage, 'node_modules'), { recursive: true })

const manifest = await writeStageManifest()
await copyFile(join(desktopDir, 'dist', 'main.js'), join(stage, 'main.js'))
await copyFile(join(desktopDir, 'dist', 'preload.cjs'), join(stage, 'preload.cjs'))
await mkdir(join(stage, 'assets'), { recursive: true })
await copyFile(join(desktopDir, 'assets', 'icon.png'), join(stage, 'assets', 'icon.png'))

for (const name of ['shared', 'node-agent', 'hub-server']) await copyPackage(name)
await cp(join(root, 'packages', 'web-ui', 'dist'), join(stage, 'packages', 'web-ui', 'dist'), { recursive: true })

// hub-server and node-agent import their workspace peers by package name at
// runtime, so mirror the canonical copies into node_modules for resolution.
for (const name of ['shared', 'node-agent']) {
  await copyTree(join(stage, 'packages', name), join(stage, 'node_modules', '@agent-mesh', name))
}
const runtime = await copyProductionClosure(['express', 'ws'])

for (const name of forbidden) {
  if (existsSync(join(stage, 'node_modules', name))) throw new Error(`Dev dependency leaked into stage: ${name}`)
}
assertFile(join(stage, 'main.js'), 'main.js')
assertFile(join(stage, 'preload.cjs'), 'preload.cjs')
assertFile(join(stage, 'packages', 'hub-server', 'dist', 'server.js'), 'hub-server/server.js')
assertFile(join(stage, 'packages', 'hub-server', 'dist', 'bootstrap.js'), 'hub-server/bootstrap.js')
assertFile(join(stage, 'packages', 'node-agent', 'dist', 'cli.js'), 'node-agent/cli.js')
assertFile(join(stage, 'packages', 'node-agent', 'amesh-node.mjs'), 'node-agent/amesh-node.mjs')
assertFile(join(stage, 'packages', 'shared', 'dist', 'index.js'), 'shared/index.js')
assertFile(join(stage, 'packages', 'web-ui', 'dist', 'index.html'), 'web-ui/index.html')
assertFile(join(stage, 'node_modules', 'express', 'package.json'), 'express')
assertFile(join(stage, 'node_modules', 'ws', 'package.json'), 'ws')

const total = await sizeOf(stage)
process.stdout.write(`Stage ready for AgentMesh ${manifest.version} at ${stage}\n`)
process.stdout.write(`Runtime packages: ${runtime.length} (${runtime.slice(0, 8).join(', ')}${runtime.length > 8 ? ', ...' : ''})\n`)
process.stdout.write(`Stage size: ${(total / 1024 / 1024).toFixed(1)} MiB\n`)
