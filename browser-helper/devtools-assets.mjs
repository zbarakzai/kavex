import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { firstResource, frontendPaths } from './devtools-resource-map.mjs'

const require = createRequire(import.meta.url)
const mime = new Map(Object.entries({
  css: 'text/css', gif: 'image/gif', html: 'text/html', ico: 'image/x-icon',
  js: 'text/javascript', json: 'application/json', png: 'image/png',
  svg: 'image/svg+xml', wasm: 'application/wasm', webp: 'image/webp',
  woff2: 'font/woff2', avif: 'image/avif',
}))

export function chromiumExecutable(explicit) {
  // Playwright's public executablePath() resolves full Chrome, not the headless
  // shell Kavex stages. Keep this lookup with the matching asset/runtime pin.
  return explicit ?? require('playwright-core/lib/coreBundle').registry.registry
    .findExecutable('chromium-headless-shell').executablePath()
}

function readPack(bytes, resources) {
  if (bytes.length < 12 || bytes.readUInt32LE(0) !== 5) throw new Error('Unsupported Chromium resource pack.')
  const count = bytes.readUInt16LE(8)
  const aliases = bytes.readUInt16LE(10)
  const aliasStart = 12 + (count + 1) * 6
  if (aliasStart + aliases * 4 > bytes.length) throw new Error('Invalid Chromium resource index.')
  const entry = index => {
    const offset = 12 + index * 6
    const start = bytes.readUInt32LE(offset + 2)
    const end = bytes.readUInt32LE(offset + 8)
    if (start > end || end > bytes.length) throw new Error('Invalid Chromium resource bounds.')
    return bytes.subarray(start, end)
  }
  for (let index = 0; index < count; ++index) {
    const id = bytes.readUInt16LE(12 + index * 6)
    if (id >= firstResource && id < firstResource + frontendPaths.length) resources.set(id, entry(index))
  }
  for (let index = 0; index < aliases; ++index) {
    const offset = aliasStart + index * 4
    const id = bytes.readUInt16LE(offset)
    const target = bytes.readUInt16LE(offset + 2)
    if (id >= firstResource && id < firstResource + frontendPaths.length && target < count) resources.set(id, entry(target))
  }
}

const cache = new Map()
const maxDecodedBytes = 48 * 1024 * 1024

export async function bundledFrontend(executablePath) {
  const dir = dirname(chromiumExecutable(executablePath))
  if (cache.has(dir)) return await cache.get(dir)
  const load = (async () => {
    const resources = new Map()
    // Check headless_lib_data.pak first: Chromium headless shell stores the
    // DevTools frontend there, avoiding reading unused string packs.
    for (const name of ['headless_lib_data.pak', 'headless_lib_strings.pak', 'resources.pak']) {
      const bytes = await readFile(join(dir, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      if (bytes) readPack(bytes, resources)
      if (resources.size === frontendPaths.length) break
    }
    const paths = new Map(frontendPaths.map((name, index) => [name, firstResource + index]))
    // A fresh dock context still requests the same bundled bytes. Keep a
    // bounded cache of decoded assets and their CDP base64 encoding, never the
    // dock context or its state.
    const decoded = new Map()
    const encodedCache = new Map()
    let decodedBytes = 0
    const assets = path => {
      const cached = decoded.get(path)
      if (cached) {
        decoded.delete(path)
        decoded.set(path, cached)
        return cached
      }
      const encoded = resources.get(paths.get(path))
      if (!encoded) return null
      const contentType = mime.get(path.split('.').at(-1)) ?? 'application/octet-stream'
      const body = encoded[0] === 0x1e && encoded[1] === 0x9b
        ? brotliDecompressSync(encoded.subarray(8), { maxOutputLength: 32 * 1024 * 1024 })
        : encoded[0] === 0x1f && encoded[1] === 0x8b
          ? gunzipSync(encoded, { maxOutputLength: 32 * 1024 * 1024 }) : encoded
      const asset = { body, contentType }
      if (body !== encoded && body.length <= maxDecodedBytes) {
        while (decodedBytes + body.length > maxDecodedBytes) {
          const oldest = decoded.keys().next().value
          decodedBytes -= decoded.get(oldest).body.length
          decoded.delete(oldest)
          encodedCache.delete(oldest)
        }
        decoded.set(path, asset)
        decodedBytes += body.length
      }
      return asset
    }
    assets.encoded = path => {
      const cached = encodedCache.get(path)
      if (cached) return cached
      const asset = assets(path)
      if (!asset) return null
      const entry = { base64: asset.body.toString('base64'), contentType: asset.contentType }
      if (decoded.has(path) || asset.body.length <= maxDecodedBytes) {
        encodedCache.set(path, entry)
      }
      return entry
    }
    if (resources.size !== frontendPaths.length ||
        !assets('devtools_app.html')?.body.includes('src="./entrypoints/devtools_app/devtools_app.js"')) {
      throw new Error('This Chromium runtime does not have the matching bundled DevTools frontend.')
    }
    return assets
  })()
  cache.set(dir, load)
  try { return await load } catch (error) { cache.delete(dir); throw error }
}
