import { createWriteStream } from 'node:fs'
import { isAbsolute } from 'node:path'
import { createInterface } from 'node:readline'
import { BrowserController } from './controller.mjs'

function options(args) {
  const out = {}
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]
    const value = args[i + 1]
    if (!['--profile', '--chromium'].includes(key) || !value || !isAbsolute(value)) {
      throw new Error('Use --profile <absolute directory> and optionally --chromium <absolute executable>.')
    }
    out[key.slice(2)] = value
  }
  if (!out.profile) throw new Error('A private profile directory is required.')
  return out
}

const maxLineBytes = 8 * 1024 * 1024
const maxRequestBytes = 256 * 1024
const binaryFrames = process.env.KAVEX_BINARY_FRAMES === '1'

function send(output, message, disposable = false) {
  if (output.destroyed || (disposable && output.writableNeedDrain)) return false
  if (binaryFrames && (message.event === 'frame' || message.event === 'devtoolsFrame') && message.data) {
    const { png, jpeg, ...meta } = message.data
    const encoded = jpeg ?? png
    if (typeof encoded === 'string') {
      const imgBuf = Buffer.from(encoded, 'base64')
      const header = JSON.stringify({
        event: message.event,
        session: message.session,
        ...meta,
        format: meta.format ?? (jpeg ? 'jpeg' : 'png'),
      })
      const hdrBuf = Buffer.from(header, 'utf8')
      const total = 9 + hdrBuf.length + imgBuf.length
      if (total > maxLineBytes) return false
      const packet = Buffer.allocUnsafe(total)
      packet[0] = 0x01
      packet.writeUInt32LE(hdrBuf.length, 1)
      packet.writeUInt32LE(imgBuf.length, 5)
      hdrBuf.copy(packet, 9)
      imgBuf.copy(packet, 9 + hdrBuf.length)
      output.write(packet)
      return true
    }
  }
  const line = JSON.stringify(message)
  if (Buffer.byteLength(line) + 1 > maxLineBytes) return false
  output.write(line + '\n')
  return true
}

function errorMessage(error) {
  return String(error?.message ?? error).slice(0, 2000)
}

async function run() {
  const args = options(process.argv.slice(2))
  // Node writes to stdout pipes synchronously on Windows. Use worker-backed
  // file writes there so a slow frame reader can't block Chromium input too.
  const output = process.platform === 'win32'
    ? createWriteStream(null, { fd: 1, autoClose: false, highWaterMark: 2 * 1024 * 1024 })
    : process.stdout
  const browser = new BrowserController({
    ...args,
    emit: (session, event, data) => send(output, { event, session, data }, ['frame', 'devtoolsFrame', 'console', 'network'].includes(event)),
  })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity, terminal: false })
  let closing = false
  const shutdown = async () => {
    if (closing) return
    closing = true
    rl.close()
    process.stdin.pause()
    try {
      await browser.dispose()
    } catch (error) {
      process.stderr.write(errorMessage(error) + '\n')
      process.exitCode = 1
    }
    if (output !== process.stdout && !output.destroyed) output.end()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  output.once('error', shutdown)
  rl.once('close', shutdown)
  rl.on('line', async line => {
    if (closing) return
    let request
    try {
      if (Buffer.byteLength(line) > maxRequestBytes) throw new Error('Browser request is too large.')
      request = JSON.parse(line)
      if (!Number.isSafeInteger(request?.id) || request.id < 0) throw new Error('A valid request ID is required.')
      if (typeof request.session !== 'string' || !request.session.trim() || request.session.length > 200) {
        throw new Error('A nonempty browser tab ID is required.')
      }
      if (typeof request.method !== 'string' || !request.method) throw new Error('A browser method is required.')
      const params = request.params ?? {}
      if (typeof params !== 'object' || Array.isArray(params)) throw new Error('Browser params must be an object.')
      const result = await browser.request(request.session, request.method, params)
      if (!closing && !send(output, { id: request.id, ok: true, result })) {
        send(output, { id: request.id, ok: false, error: 'Browser response is too large.' })
      }
    } catch (error) {
      if (!closing) send(output, { id: request?.id ?? null, ok: false, error: errorMessage(error) })
    }
  })
}

run().catch(error => {
  process.stderr.write(errorMessage(error) + '\n')
  process.exitCode = 1
})
