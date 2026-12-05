#!/usr/bin/env node
import { randomUUID, randomBytes } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { NodeAgentClient } from './ws-client.js'

async function main() {
  const { values } = parseArgs({ options: {
    hub: { type: 'string' }, 'pair-token': { type: 'string' }, name: { type: 'string' },
    tag: { type: 'string', multiple: true },
    'state-dir': { type: 'string' }, 'discovery-port': { type: 'string' }, help: { type: 'boolean', short: 'h' },
  } })
  if (values.help) {
    process.stdout.write('amesh-node [--hub URL] --pair-token TOKEN [--name NAME] [--tag TAG]... [--state-dir DIR] [--discovery-port PORT]\n')
    return
  }
  const tags: string[] = []
  for (const raw of values.tag ?? []) {
    const tag = raw.trim()
    if (!tag) continue
    if (tag.length > 32) throw new Error('Each --tag value must be at most 32 characters')
    if (!tags.includes(tag)) tags.push(tag)
    if (tags.length >= 12) break
  }
  const pairToken = values['pair-token'] ?? process.env.AGENT_MESH_PAIR_TOKEN ?? ''
  const hubUrl = values.hub ?? process.env.AGENT_MESH_HUB
  if (!hubUrl && !pairToken) throw new Error('Automatic discovery requires --pair-token or AGENT_MESH_PAIR_TOKEN')
  const dir = values['state-dir'] ?? join(homedir(), '.agent-mesh')
  const path = join(dir, 'node-identity.json')
  await mkdir(dir, { recursive: true })
  await writeFile(path, JSON.stringify({ id: randomUUID(), nodeKey: randomBytes(32).toString('hex') }), { flag: 'wx', mode: 0o600 }).catch(error => {
    if (error.code !== 'EEXIST') throw error
  })
  const identity = JSON.parse(await readFile(path, 'utf8'))
  if (typeof identity?.id !== 'string' || typeof identity.nodeKey !== 'string') throw new Error('Invalid node identity file')
  const discoveryPort = values['discovery-port'] === undefined ? undefined : Number(values['discovery-port'])
  if (discoveryPort !== undefined && (!Number.isInteger(discoveryPort) || discoveryPort < 1 || discoveryPort > 65535)) throw new Error('Invalid discovery port')
  const client = new NodeAgentClient({
    ...identity, pairToken, hubUrl, name: values.name, tags: tags.length ? tags : undefined, discoveryPort,
    onStatus: (status, detail) => process.stderr.write(`${status}${detail ? ` - ${detail}` : ''}\n`),
  }).start()
  const stop = () => { void client.stop() }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

void main().catch(error => { process.stderr.write(`${error.message}\n`); process.exitCode = 1 })
