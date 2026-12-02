import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'

const helperFile = fileURLToPath(new URL('./main.mjs', import.meta.url))
const helpers = new Map()

async function profile(t) {
  const dir = await mkdtemp(join(tmpdir(), 'kavex-browser-test-'))
  const launched = new Set()
  helpers.set(dir, launched)
  t.after(async () => {
    for (const stop of launched) await stop()
    helpers.delete(dir)
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 })
  })
  return dir
}

async function fixture(t, observe = () => {}) {
  const server = createServer((req, res) => {
    observe(req.url)
    if (req.url === '/startup-redirect') {
      res.writeHead(302, { Location: `http://outside.localhost:${server.address().port}/unexpected` })
      return res.end()
    }
    if (req.url === '/ping') return res.end('pong')
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/second') return res.end('<title>Second page</title><h1>Second</h1>')
    if (req.url === '/cookie') {
      const saved = /(?:^|; )kavex_browser_smoke=1(?:;|$)/.test(req.headers.cookie ?? '')
      return res.end(saved ? '<title>Cookie present</title>' : '<title>No cookie</title>')
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: `http://0.0.0.0:${server.address().port}/unexpected` })
      return res.end()
    }
    if (req.url === '/patched-dom') {
      return res.end(`<title>Isolated DOM fixture</title>
        <style>body{margin:0}button{width:120px;height:40px}</style><button id="actual">Real item</button>
        <script>
          document.elementFromPoint = () => null
          document.querySelectorAll = () => []
          console.info('helper bridge: ' + typeof window.kavex + '/' + typeof window.browserHelper)
        </script>`)
    }
    if (req.url === '/error') {
      res.statusCode = 503
      return res.end('<title>Temporarily unavailable</title>')
    }
    res.setHeader('Set-Cookie', 'kavex_browser_smoke=1; Max-Age=86400; SameSite=Lax; Path=/')
    res.end(`<title>First page</title>
      <style>body{margin:0}button{width:140px;height:60px}</style>
      <button id="inspect-me" onclick="this.textContent='Clicked'">Inspect me</button>
      <input id="editor" aria-label="Editor"><a href="/second">Open another page</a>
      <script>console.info('browser fixture ready'); fetch('/ping')</script>`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)) })
  return `http://127.0.0.1:${server.address().port}`
}

function launch(dir) {
  const proc = spawn(process.execPath, [helperFile, '--profile', dir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const requests = new Map()
  const events = []
  let id = 1
  let stderr = ''
  let exited = false
  const done = once(proc, 'exit')
  proc.stderr.setEncoding('utf8').on('data', text => { stderr = (stderr + text).slice(-4000) })
  proc.stdin.on('error', () => {})
  createInterface({ input: proc.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.event) events.push(message)
    if (requests.has(message.id)) {
      const call = requests.get(message.id)
      requests.delete(message.id)
      clearTimeout(call.timeout)
      call.resolve(message)
    }
  })
  proc.on('exit', code => {
    exited = true
    for (const call of requests.values()) {
      clearTimeout(call.timeout)
      call.reject(new Error(`helper exited (${code}): ${stderr}`))
    }
    requests.clear()
  })
  const stop = async () => {
    if (!exited) {
      proc.stdin.end()
      const timeout = setTimeout(() => proc.kill(), 5000)
      try { await done } finally { clearTimeout(timeout) }
    }
  }
  helpers.get(dir).add(stop)
  return {
    events,
    stop,
    breakOutput() {
      proc.stdout.destroy()
      proc.stdin.write(JSON.stringify({ id: 9999, session: 'tab-a', method: 'state', params: {} }) + '\n')
      return Promise.race([
        done,
        delay(7000, undefined, { ref: false }).then(() => { throw new Error('helper did not close when its output broke') }),
      ])
    },
    send(method, params = {}, session = 'tab-a') {
      if (exited) return Promise.reject(new Error(`helper already exited: ${stderr}`))
      const request = { id: id++, session, method, params }
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          requests.delete(request.id)
          reject(new Error(`${method} did not return: ${stderr}`))
        }, 20000)
        requests.set(request.id, { timeout, resolve, reject })
        proc.stdin.write(JSON.stringify(request) + '\n')
      })
    },
    async call(method, params, session) {
      const result = await this.send(method, params, session)
      assert.equal(result.ok, true, result.error)
      return result.result
    },
  }
}

async function waitFor(get) {
  for (let i = 0; i < 100; i++) {
    const value = await get()
    if (value) return value
    await delay(50)
  }
  throw new Error('browser event/observation did not arrive')
}

test('navigates local addresses, returns usable history, and isolates tab navigation', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  assert.equal((await child.call('navigate', { url: url.slice(7) })).title, 'First page')
  assert.equal((await child.call('navigate', { url: url + '/second' })).title, 'Second page')
  assert.equal((await child.call('state', {}, 'tab-b')).url, 'about:blank')
  assert.equal((await child.call('back')).url, url + '/')
  assert.equal((await child.call('forward')).url, url + '/second')
  assert.equal((await child.call('reload')).title, 'Second page')
  const journal = await child.call('history')
  assert.equal(journal.entries[journal.currentIndex].url, url + '/second')
})

test('restores private cookies and the committed URL after restart, not a closed tab', async t => {
  const url = await fixture(t)
  const dir = await profile(t)
  const first = launch(dir)
  await first.call('navigate', { url })
  await first.call('navigate', { url: url + '/second' })
  await first.call('navigate', { url }, 'closed-tab')
  await first.call('close', {}, 'closed-tab')
  await first.stop()
  const second = launch(dir)
  assert.equal((await second.call('state')).url, url + '/second')
  assert.equal((await second.call('state', {}, 'closed-tab')).url, 'about:blank')
  assert.equal((await second.call('navigate', { url: url + '/cookie' })).title, 'Cookie present')
  const separate = launch(await profile(t))
  assert.equal((await separate.call('navigate', { url: url + '/cookie' })).title, 'No cookie')
})

test('rejected navigation does not replace the open page, error pages are actionable', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  const invalid = await child.send('navigate', { url: 'file:///sample.html' })
  assert.equal(invalid.ok, false)
  assert.match(invalid.error, /HTTP.*HTTPS/i)
  assert.equal((await child.call('state')).url, url + '/')
  const state = await child.call('navigate', { url: url + '/error' })
  assert.match(state.error, /503/)
  const restarted = await child.call('restart')
  assert.equal(restarted.url, url + '/error')
  assert.match(restarted.error, /503/)
})

test('streams frames only for visible tabs; inspection picks without activating the page element', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  assert.deepEqual(await child.call('resize', { width: 440, height: 300, scale: 1 }), { width: 440, height: 300 })
  await child.call('visibility', { visible: true })
  const frame = await waitFor(() => child.events.find(e => e.event === 'frame'))
  assert.equal(frame.session, 'tab-a')
  assert.equal(frame.data.width, 440)
  assert.equal(frame.data.height, 300)
  assert.equal(Buffer.from(frame.data.png, 'base64').subarray(1, 4).toString(), 'PNG')
  await child.call('inspect', { enabled: true })
  await child.call('pointer', { kind: 'move', x: 25, y: 20 })
  const hover = await waitFor(() => child.events.find(e => e.event === 'selection' && e.data.kind === 'hover'))
  assert.equal(hover.data.element.selector, '#inspect-me')
  await child.call('pointer', { kind: 'down', x: 25, y: 20 })
  const picked = await child.call('pointer', { kind: 'up', x: 25, y: 20 })
  assert.equal(picked.element.text, 'Inspect me')
  assert.equal(picked.element.rect.width, 140)
  assert.equal(picked.screenshot.mimeType, 'image/png')
  assert.equal(picked.screenshot.width, 140)
  assert.equal(isAbsolute(picked.screenshot.path), true)
  assert.equal((await readFile(picked.screenshot.path)).subarray(1, 4).toString(), 'PNG')
  assert.match((await child.call('snapshot')).text, /Inspect me/)
  await child.call('inspect', { enabled: false })
  await child.call('pointer', { kind: 'click', x: 25, y: 20 })
  assert.match((await child.call('snapshot')).text, /Clicked/)
  await child.call('visibility', { visible: false })
  const frames = child.events.filter(e => e.event === 'frame').length
  await delay(450)
  assert.equal(child.events.filter(e => e.event === 'frame').length, frames)
})

test('normal browser input, diagnostics, and region screenshot use the same rendered page', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  const original = await child.call('snapshot')
  const field = original.elements.find(item => item.selector === '#editor')
  assert.ok(field)
  await child.call('pointer', { kind: 'click', x: field.rect.x + 5, y: field.rect.y + 5 })
  await child.call('text', { text: 'hello!' })
  await child.call('key', { kind: 'press', key: 'Backspace' })
  const updated = (await child.call('snapshot')).elements.find(item => item.selector === '#editor')
  assert.equal(updated.value, 'hello')
  const consoleRecord = await waitFor(async () => (await child.call('console')).find(e => e.text === 'browser fixture ready'))
  assert.equal(consoleRecord.level, 'info')
  const networkRecord = await waitFor(async () => (await child.call('network')).find(e => e.url === url + '/ping' && e.status === 200))
  assert.equal(networkRecord.method, 'GET')
  const shot = await child.call('screenshot', { rect: { x: 10, y: 10, width: 31, height: 29 } })
  assert.equal(shot.width, 31)
  assert.equal(shot.height, 29)
})
test('agent mode requires a visible loopback tab and stops a non-loopback redirect', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  assert.equal((await child.send('snapshot', { localOnly: true })).ok, false)
  await child.call('visibility', { visible: true })
  assert.match((await child.call('snapshot', { localOnly: true })).url, /127\.0\.0\.1/)
  const history = await child.call('history', { localOnly: true })
  assert.ok(history.entries.every(entry => entry.url.startsWith(url + '/')))
  assert.equal(history.entries[history.currentIndex].url, url + '/')
  assert.equal((await child.send('back', { localOnly: true })).ok, false)
  assert.equal((await child.call('state')).url, url + '/')
  const direct = await child.send('navigate', { url: 'http://0.0.0.0', localOnly: true })
  assert.equal(direct.ok, false)
  assert.match(direct.error, /loopback/)
  const redirected = await child.call('navigate', { url: url + '/redirect', localOnly: true })
  assert.match(redirected.error, /loopback/)
  assert.doesNotMatch(redirected.url, /0\.0\.0\.0/)
})

test('a broken output pipe shuts down Chromium and releases its private profile', async t => {
  const dir = await profile(t)
  const child = launch(dir)
  await child.call('state')
  const [code, signal] = await child.breakOutput()
  assert.equal(signal, null)
  assert.equal(code, 0)
  assert.equal((await launch(dir).call('state')).url, 'about:blank')
})

test('document code cannot modify picker or snapshot primitives', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url: url + '/patched-dom' })
  assert.equal((await child.call('snapshot')).elements[0]?.selector, '#actual')
  const picked = await child.call('pick', { x: 10, y: 10 })
  assert.equal(picked.element?.text, 'Real item')
  const logs = await child.call('console')
  assert.ok(logs.some(record => record.text === 'helper bridge: undefined/undefined'))
})

test('queued input after close does not resurrect an old page or emit a stale frame', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  await child.call('visibility', { visible: true })
  await waitFor(() => child.events.find(e => e.event === 'frame'))
  await child.call('resize', { width: 380, height: 275, scale: 1 })
  const afterResize = child.events.length
  await waitFor(() => child.events.find(e => e.event === 'frame' && e.data.width === 380))
  assert.ok(child.events.slice(afterResize).filter(e => e.event === 'frame').every(e => e.data.width === 380))
  const closed = child.call('close')
  const lateInput = child.send('pointer', { kind: 'click', x: 10, y: 10 })
  await closed
  const afterClose = child.events.length
  assert.equal((await lateInput).ok, false)
  await delay(400)
  assert.equal(child.events.slice(afterClose).some(e => e.event === 'frame'), false)
  assert.equal((await child.call('state')).url, 'about:blank')
})

test('a shell startup opens the explicit loopback target without restoring an old URL or following its off-scope redirect', async t => {
  const visits = []
  const url = await fixture(t, path => visits.push(path))
  const dir = await profile(t)
  const first = launch(dir)
  await first.call('navigate', { url: url + '/saved' })
  await first.stop()
  visits.length = 0

  const second = launch(dir)
  await second.call('resize', { width: 440, height: 300, scale: 1 })
  await second.call('visibility', { visible: true })
  assert.equal(visits.includes('/saved'), false)
  const blocked = await second.call('navigate', { url: url + '/startup-redirect', localStartup: true })
  assert.match(blocked.error, /loopback/)
  assert.ok(visits.includes('/startup-redirect'))
  assert.equal(visits.includes('/unexpected'), false)
  assert.doesNotMatch(blocked.url, /outside\.localhost/)
})
