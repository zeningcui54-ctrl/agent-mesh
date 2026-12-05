#!/usr/bin/env node
// Draws the AgentMesh brand mark with pure vector maths and encodes it as a
// 256x256 PNG. No external image assets or native dependencies are involved.
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'

const SIZE = 256
const SCALE = 4
const W = SIZE * SCALE
const TERRACOTTA_TOP = [208, 106, 69]
const TERRACOTTA_BOTTOM = [181, 80, 47]
const CREAM = [246, 236, 228]

const pixels = new Float32Array(W * W * 4)

const clamp = (value, min, max) => Math.min(max, Math.max(min, value))
const mix = (a, b, t) => a.map((channel, index) => channel + (b[index] - channel) * t)

function blend(x, y, color, alpha) {
  if (x < 0 || y < 0 || x >= W || y >= W || alpha <= 0) return
  const index = (y * W + x) * 4
  const destinationAlpha = pixels[index + 3]
  const outAlpha = alpha + destinationAlpha * (1 - alpha)
  if (outAlpha <= 0) return
  for (let channel = 0; channel < 3; channel++) {
    pixels[index + channel] = (color[channel] * alpha + pixels[index + channel] * destinationAlpha * (1 - alpha)) / outAlpha
  }
  pixels[index + 3] = outAlpha
}

function insideRoundedRect(x, y, size, radius) {
  const left = radius
  const right = size - radius
  const top = radius
  const bottom = size - radius
  const nearestX = clamp(x, left, right)
  const nearestY = clamp(y, top, bottom)
  return (x - nearestX) ** 2 + (y - nearestY) ** 2 <= radius ** 2
}

function drawBackground() {
  const radius = 56 * SCALE
  for (let y = 0; y < W; y++) {
    const t = y / (W - 1)
    const base = mix(TERRACOTTA_TOP, TERRACOTTA_BOTTOM, t)
    for (let x = 0; x < W; x++) {
      if (!insideRoundedRect(x + 0.5, y + 0.5, W, radius)) continue
      blend(x, y, base, 1)
    }
  }
  // Soft warm highlight in the upper-left for depth.
  const cx = W * 0.34
  const cy = W * 0.24
  const glow = W * 0.55
  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      if (pixels[(y * W + x) * 4 + 3] === 0) continue
      const distance = Math.hypot(x - cx, y - cy)
      if (distance > glow) continue
      blend(x, y, CREAM, 0.1 * (1 - distance / glow))
    }
  }
}

function drawSegment(ax, ay, bx, by, width, color, alpha) {
  const half = width / 2
  const minX = Math.max(0, Math.floor(Math.min(ax, bx) - half - 1))
  const maxX = Math.min(W - 1, Math.ceil(Math.max(ax, bx) + half + 1))
  const minY = Math.max(0, Math.floor(Math.min(ay, by) - half - 1))
  const maxY = Math.min(W - 1, Math.ceil(Math.max(ay, by) + half + 1))
  const dx = bx - ax
  const dy = by - ay
  const lengthSquared = dx * dx + dy * dy || 1
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      const t = clamp(((x - ax) * dx + (y - ay) * dy) / lengthSquared, 0, 1)
      const distance = Math.hypot(x - (ax + dx * t), y - (ay + dy * t))
      if (distance <= half) blend(x, y, color, alpha)
    }
  }
}

function drawCircle(cx, cy, radius, color, alpha = 1) {
  const minX = Math.max(0, Math.floor(cx - radius - 1))
  const maxX = Math.min(W - 1, Math.ceil(cx + radius + 1))
  const minY = Math.max(0, Math.floor(cy - radius - 1))
  const maxY = Math.min(W - 1, Math.ceil(cy + radius + 1))
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      if (Math.hypot(x + 0.5 - cx, y + 0.5 - cy) <= radius) blend(x, y, color, alpha)
    }
  }
}

function drawMark() {
  const s = (value) => value * SCALE
  const a = [s(84), s(96)]
  const b = [s(176), s(84)]
  const c = [s(128), s(180)]
  const lineWidth = s(11)
  drawSegment(a[0], a[1], b[0], b[1], lineWidth, CREAM, 0.86)
  drawSegment(b[0], b[1], c[0], c[1], lineWidth, CREAM, 0.86)
  drawSegment(c[0], c[1], a[0], a[1], lineWidth, CREAM, 0.86)
  drawCircle(a[0], a[1], s(26), CREAM)
  drawCircle(b[0], b[1], s(26), CREAM)
  drawCircle(c[0], c[1], s(35), CREAM)
  // Focal ring: punch the centre back to the warm background.
  const t = clamp(c[1] / (W - 1), 0, 1)
  drawCircle(c[0], c[1], s(20), mix(TERRACOTTA_TOP, TERRACOTTA_BOTTOM, t))
  drawCircle(c[0], c[1], s(6), CREAM)
}

function downsample() {
  const output = Buffer.alloc(SIZE * SIZE * 4)
  const samples = SCALE * SCALE
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let alpha = 0
      let red = 0
      let green = 0
      let blue = 0
      for (let sy = 0; sy < SCALE; sy++) {
        for (let sx = 0; sx < SCALE; sx++) {
          const index = ((y * SCALE + sy) * W + x * SCALE + sx) * 4
          const a = pixels[index + 3]
          alpha += a
          red += pixels[index] * a
          green += pixels[index + 1] * a
          blue += pixels[index + 2] * a
        }
      }
      const out = (y * SIZE + x) * 4
      const a = alpha / samples
      output[out] = a > 0 ? Math.round(red / alpha) : 0
      output[out + 1] = a > 0 ? Math.round(green / alpha) : 0
      output[out + 2] = a > 0 ? Math.round(blue / alpha) : 0
      output[out + 3] = Math.round(a * 255)
    }
  }
  return output
}

const crcTable = new Uint32Array(256)
for (let n = 0; n < 256; n++) {
  let value = n
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
  crcTable[n] = value >>> 0
}

function crc32(buffer) {
  let crc = 0xffffffff
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

function chunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, crc])
}

function encodePng(rgba) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(SIZE, 0)
  header.writeUInt32BE(SIZE, 4)
  header[8] = 8
  header[9] = 6
  const stride = SIZE * 4
  const raw = Buffer.alloc((stride + 1) * SIZE)
  for (let y = 0; y < SIZE; y++) {
    raw[y * (stride + 1)] = 0
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride)
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

drawBackground()
drawMark()
const output = encodePng(downsample())
const scripts = dirname(fileURLToPath(import.meta.url))
const assets = join(scripts, '..', 'assets')
mkdirSync(assets, { recursive: true })
const target = join(assets, 'icon.png')
writeFileSync(target, output)
process.stdout.write(`Wrote ${target} (${SIZE}x${SIZE}, ${output.length} bytes)\n`)
