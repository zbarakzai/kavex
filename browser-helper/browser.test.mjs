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
import { BrowserController } from './controller.mjs'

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
    observe(req.url, req.headers)
    if (req.url === '/startup-redirect') {
      res.writeHead(302, { Location: `http://outside.localhost:${server.address().port}/unexpected` })
      return res.end()
    }
    if (req.url === '/ping' || req.url === '/ping?pipe-input') return res.end('pong')
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url.startsWith('/device-')) {
      const landscape = req.url === '/device-landscape'
      const noMeta = req.url === '/device-no-meta'
      return res.end(`${noMeta ? '' : '<meta name="viewport" content="width=device-width, initial-scale=1">'}
        <style>body{margin:0;min-height:160vh}button{position:absolute;left:40px;top:70px;width:100px;height:44px}
        @media(orientation:landscape){button{left:170px}}
        @media(min-resolution:2dppx){button{width:120px}}</style>
        <button id="${landscape ? 'landscape' : 'portrait'}" onclick="this.textContent='Clicked'">Device target</button>
        <output style="position:absolute;top:180px"></output>
        <script>
          const output = document.querySelector('output');
          if (!['/device-portrait', '/device-landscape', '/device-no-meta'].includes(location.pathname)) {
            document.body.append(Object.assign(document.createElement('p'), {textContent: navigator.userAgent}));
          }
          const update = () => {
            const metrics = [innerWidth,innerHeight,screen.width,screen.height,devicePixelRatio,navigator.maxTouchPoints,
              matchMedia('(pointer: coarse)').matches,screen.orientation.type].join('/');
            if (output.textContent !== metrics) output.textContent = metrics;
          };
          update(); setInterval(update, 100);
          document.querySelector('button').addEventListener('pointerdown', e => console.info('device pointer: ' + e.pointerType));
        </script>`)
    }
    if (req.url === '/second') return res.end('<title>Second page</title><h1>Second</h1>')
    if (req.url === '/dock-order') {
      return res.end(`<title>Preview ready</title><body onkeydown="document.title = event.key">
        <input style="position:absolute;top:50px;left:50px" value=""><script>
        const editor = document.querySelector('input'), events = [];
        for (const name of ['pointerdown','focus','pointerup','click','input','keydown','keyup']) {
          editor.addEventListener(name, () => events.push(name === 'input' ? editor.value : name));
        }
        editor.addEventListener('keyup', () => document.title = events.join('/'));
        </script></body>`)
    }
    if (req.url === '/canvas-menu') {
      return res.end(`<title>Closed</title><body style="margin:0">
        <canvas width="240" height="180"></canvas><script>
          const canvas = document.querySelector('canvas'), ctx = canvas.getContext('2d')
          let open = false
          canvas.onclick = e => { open = true; document.title = 'Open ' + e.detail }
          canvas.ondblclick = () => { document.title = 'Double' }
          window.onkeydown = e => { document.title = e.key + (e.repeat ? ' held' : ' pressed') }
          canvas.onwheel = e => {
            e.preventDefault()
            document.title = [e.deltaX, e.deltaY, e.ctrlKey].join('/')
          }
          canvas.onpointermove = e => {
            if (!open) return
            const row = Math.floor(e.offsetY / 30)
            ctx.clearRect(0, 0, 240, 180)
            ctx.fillRect(0, row * 30, 240, 30)
            document.title = 'Row ' + row + ' buttons ' + e.buttons
          }
          canvas.onpointerleave = () => {
            ctx.clearRect(0, 0, 240, 180)
            document.title = 'Outside'
          }
        </script>`)
    }
    if (req.url === '/pipe-input') {
      return res.end(`<title>Pipe input</title><canvas width="800" height="600"></canvas><script>
        document.addEventListener('keydown', ({ key }) => {
          if (key === 'b') { fetch('/ping?pipe-input'); return }
          const ctx = document.querySelector('canvas').getContext('2d');
          const pixels = ctx.createImageData(800, 600); let v = 32947;
          for (let i = 0; i < pixels.data.length; i += 4) {
            v ^= v << 13; v ^= v >>> 17; v ^= v << 5;
            pixels.data[i] = v; pixels.data[i + 1] = v >>> 8; pixels.data[i + 2] = v >>> 16; pixels.data[i + 3] = 255;
          }
          ctx.putImageData(pixels, 0, 0);
        });</script>`)
    }
    if (req.url === '/cookie') {
      const saved = /(?:^|; )kavex_browser_smoke=1(?:;|$)/.test(req.headers.cookie ?? '')
      return res.end(saved ? '<title>Cookie present</title>' : '<title>No cookie</title>')
    }
    if (req.url === '/storage') {
      return res.end(`<script>document.title = localStorage.getItem('saved') ?? 'Empty'; localStorage.setItem('saved', 'Stored')</script>`)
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
    if (req.url === '/design-targets') {
      // Keep the input focused for inspector tests without blinking in screenshots.
      return res.end(`<title>Design targets</title>
        <style>body{margin:0;height:1400px} #outer{position:absolute;left:20px;top:70px;width:180px;height:72px;
        display:grid;place-items:center;border:0;padding:0}
        #leaf{display:block;width:64px;height:28px;margin:auto} input{position:absolute;left:20px;top:8px;caret-color:transparent}
        @media(max-width:400px){#outer{left:60px}}
        @media(min-resolution:1.1dppx){#outer{width:206px}}</style>
        <input autofocus aria-label="Page input"><button id="outer" onclick="this.dataset.clicked=1">
        <span id="leaf" class="caption emphasis">Pick me</span></button>
        <script>document.addEventListener('click', e => console.info('clicked: ' + e.target.id))</script>`)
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

function launch(dir, displayScale) {
  const runtime = process.env.KAVEX_TEST_CHROMIUM
  const proc = spawn(process.execPath, [helperFile, '--profile', dir, ...(runtime ? ['--chromium', runtime] : [])], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: displayScale ? { ...process.env, KAVEX_DISPLAY_SCALE: String(displayScale) } : process.env,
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
    pauseOnLargeOutput() {
      return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          proc.stdout.off('data', onData)
          reject(new Error('no large browser frame reached the pipe'))
        }, 5000)
        const onData = chunk => {
          if (chunk.length < 4096) return
          clearTimeout(timeout)
          proc.stdout.off('data', onData)
          proc.stdout.pause()
          resolve(() => proc.stdout.resume())
        }
        proc.stdout.on('data', onData)
      })
    },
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

test('emulation prepares a tab without starting Chromium and is not an agent operation', async t => {
  const events = []
  const browser = new BrowserController({ profile: await profile(t), emit: (...args) => events.push(args) })
  t.after(() => browser.dispose())
  const desktop = { enabled: true, width: 1920, height: 1080, scale: 'fit' }
  const normalized = {
    ...desktop, dpr: 0, uaProfile: 'none', touch: false, mobile: false, xray: false, rulers: false,
  }
  assert.deepEqual(await browser.request('tab-a', 'emulation', desktop), normalized)
  assert.deepEqual(events, [['tab-a', 'emulation-state', normalized]])
  await assert.rejects(browser.request('tab-a', 'emulation', { ...desktop, localOnly: true }), /visible loopback/)
  await assert.rejects(browser.request('tab-a', 'emulation', { ...desktop, width: 4097 }), /whole CSS pixels/)
  await assert.rejects(browser.request('tab-a', 'emulation', { ...desktop, uaProfile: 'custom UA' }), /profile/)
  assert.deepEqual(await browser.request('tab-a', 'emulation', { enabled: false }), { enabled: false })
  assert.equal(events.some(([, event]) => event === 'state' || event === 'frame'), false)
})

test('responsive emulation retains a CSS viewport, native touch and clean X-ray evidence across rotation and navigation', async t => {
  const base = await fixture(t)
  const child = launch(await profile(t))
  const portrait = { width: 390, height: 844 }
  const landscape = { width: 844, height: 390 }
  const desktop = { width: 700, height: 540 }
  const url = base + '/device-portrait'
  const settings = { enabled: true, ...portrait, scale: 0.5, dpr: 2, uaProfile: 'android-mobile',
    touch: true, mobile: true, xray: false, rulers: true }
  const frame = (start, check) => waitFor(() => child.events.slice(start).find(e => e.session === 'tab-a' && e.event === 'frame' && check(e.data))?.data)
  const metrics = value => waitFor(async () => (await child.call('snapshot')).text.includes(value))
  const rect = { x: 40, y: 70, width: 120, height: 44 }
  assert.deepEqual(await child.call('emulation', settings), settings)
  assert.equal(child.events.some(e => e.event === 'state'), false)
  assert.equal((await child.send('emulation', { ...settings, localOnly: true })).ok, false)
  await child.call('visibility', { visible: true })
  await child.call('resize', { ...desktop, scale: 1 })
  await child.call('navigate', { url })
  await metrics('390/844/390/844/2/5/true/')
  const orientation = (await child.call('snapshot')).text.match(/true\/([\w-]+)/)[1]
  const firstDocument = child.events.length
  await child.call('resize', { ...desktop, scale: 1.25 })
  const before = await frame(firstDocument, f => f.viewport.width === 390 && f.viewport.height === 844 && f.width > 390)
  assert.equal(before.xray, undefined)
  const evidence = await child.call('screenshot', { rect })
  assert.deepEqual([evidence.width, evidence.height], [120, 44])

  const toggled = child.events.length
  await child.call('emulation', { ...settings, xray: true })
  const outlined = await frame(toggled, f => f.png !== before.png)
  assert.equal(outlined.xray, undefined)
  const picked = await child.call('pick', { x: 41, y: 71 })
  assert.deepEqual(picked.element.rect, rect)
  assert.equal(picked.element.styles['outline-color'], 'rgba(58, 150, 221, 0.72)')
  assert.equal(picked.element.styles['outline-offset'], '-1px')
  assert.deepEqual(await readFile(picked.screenshot.path), await readFile(evidence.path))

  await child.call('inspect', { enabled: true })
  const inspection = await child.call('pointer', { kind: 'click', x: 41, y: 71, viewport: portrait })
  const selected = [{ selector: inspection.element.selector, selectionId: inspection.id }]
  const selection = await child.call('screenshot', { url, selected })
  assert.deepEqual(await readFile(selection.path), await readFile(evidence.path))
  await child.call('emulation', { ...settings, scale: 1.5, xray: true })
  const manuallyScaled = await child.call('screenshot', { url, selected })
  assert.deepEqual(await readFile(manuallyScaled.path), await readFile(evidence.path))
  assert.equal((await child.call('snapshot')).elements[0].text, 'Device target')
  await child.call('inspect', { enabled: false })
  await child.call('pointer', { kind: 'down', x: 41, y: 71, viewport: portrait })
  await child.call('pointer', { kind: 'up', x: 41, y: 71, viewport: portrait })
  await waitFor(async () => (await child.call('snapshot')).elements[0].text === 'Clicked')
  assert.ok((await child.call('console')).some(e => e.text === 'device pointer: touch'))

  const rotated = child.events.length
  await child.call('emulation', { ...settings, ...landscape, scale: 'fit', xray: true })
  await child.call('navigate', { url: base + '/device-landscape' })
  await metrics(`844/390/844/390/2/5/true/${orientation}`)
  const fresh = await frame(rotated, f => f.viewport.width === 844)
  assert.deepEqual(fresh.viewport, landscape)
  assert.equal(fresh.visualScale, 1)
  const landscapePick = await child.call('pick', { x: 171, y: 71 })
  assert.equal(landscapePick.element.selector, '#landscape')
  assert.equal(landscapePick.element.styles['outline-style'], 'solid')
  assert.equal((await child.send('screenshot', { url, selected })).ok, false)

  await child.call('emulation', { ...settings, xray: true })
  const noMeta = child.events.length
  await child.call('navigate', { url: base + '/device-no-meta' })
  assert.ok((await frame(noMeta, f => f.viewport.width === portrait.width && f.visualScale < 1)).visualScale > 0)
  const afterNoMeta = (await child.call('snapshot')).elements[0]
  // Chromium shrinks a 980 CSS px layout to the screen on a mobile page
  // without a viewport meta tag. All preview tools follow that visual result.
  assert.ok(afterNoMeta.rect.width < 60)
  const point = { x: afterNoMeta.rect.x + 3, y: afterNoMeta.rect.y + 3 }
  assert.equal((await child.call('pick', point)).element.selector, '#portrait')
  const mobileCrop = await child.call('screenshot', { rect: { ...point, width: 20, height: 10 } })
  assert.ok(mobileCrop.width >= 20 && mobileCrop.width <= 21)
  await child.call('pointer', { kind: 'click', ...point, viewport: portrait })
  await waitFor(async () => (await child.call('snapshot')).elements[0].text === 'Clicked')
  await child.call('emulation', { ...settings, ...landscape, xray: true })
  await child.call('navigate', { url: base + '/device-landscape' })

  await child.call('visibility', { visible: false })
  const hidden = child.events.length
  await child.call('visibility', { visible: true }, 'tab-b')
  await child.call('navigate', { url }, 'tab-b')
  await waitFor(() => child.events.slice(hidden).find(e => e.session === 'tab-b' && e.event === 'frame'))
  assert.equal(child.events.slice(hidden).some(e => e.session === 'tab-a' && e.event === 'frame'), false)
  assert.notEqual((await child.call('pick', { x: 41, y: 71 }, 'tab-b')).element.styles['outline-style'], 'solid')
  await child.call('visibility', { visible: false }, 'tab-b')
  const resumed = child.events.length
  await child.call('visibility', { visible: true })
  await frame(resumed, f => f.viewport.width === 844)
  assert.equal((await child.call('pick', { x: 171, y: 71 })).element.styles['outline-style'], 'solid')

  const disabled = child.events.length
  await child.call('emulation', { enabled: false })
  const normal = await frame(disabled, f => f.viewport.width === desktop.width)
  assert.deepEqual(normal.viewport, desktop)
  assert.equal(normal.xray, undefined)
  await metrics('700/540/700/540/1/0/false/')
  assert.notEqual((await child.call('pick', { x: 171, y: 71 })).element.styles['outline-style'], 'solid')
})

test('device presets change request and navigator UA, preserve exact DPR, and restore Chromium defaults', async t => {
  const headers = new Map()
  const base = await fixture(t, (url, requestHeaders) => headers.set(url, requestHeaders['user-agent']))
  const child = launch(await profile(t))
  const desktop = { width: 700, height: 540 }
  const settings = { enabled: true, width: 412, height: 923, mobile: true, touch: true }
  await child.call('visibility', { visible: true })
  await child.call('resize', desktop)
  const navigate = async path => {
    await child.call('navigate', { url: base + path })
    const result = await waitFor(async () => {
      const { text } = await child.call('snapshot')
      return text.includes('Device target') && text
    })
    return [headers.get(path), result]
  }
  const [nativeUA, nativeText] = await navigate('/device-native')
  assert.ok(nativeUA)
  const check = async (profile, dpr, ua, input = {}) => {
    await child.call('emulation', { ...settings, uaProfile: profile, dpr, ...input })
    const [requestUA, text] = await navigate('/device-' + profile)
    assert.match(requestUA, ua)
    assert.ok(text.includes(requestUA), 'navigator and HTTP UA should agree')
    assert.match(text, new RegExp(`/${dpr || 1}/${input.touch === false ? 0 : 5}/`))
  }
  await check('pixel-10', 2.625, /Android 16; Pixel 10.*Mobile/)
  await check('galaxy-s25-ultra', 2.8125, /Android 16; SM-S938B.*Mobile/)
  await check('iphone-17', 3, /iPhone.*Mobile.*Safari/)
  await check('ipad-mini', 2, /iPad.*Mobile.*Safari/)
  await check('ipad-air-11', 2, /Macintosh.*Safari/)
  await check('none', 0, new RegExp(nativeUA.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), { mobile: false, touch: false })
  await child.call('emulation', { ...settings, uaProfile: 'android-mobile', dpr: 2 })
  await child.call('emulation', { enabled: false })
  const [restored, restoredText] = await navigate('/device-restored')
  assert.equal(restored, nativeUA)
  assert.equal(restoredText, nativeText)
  await child.call('emulation', { ...settings, uaProfile: 'android-mobile', dpr: 2 })
  await child.call('close')
  await child.call('visibility', { visible: true })
  await child.call('resize', desktop)
  const [reopened, reopenedText] = await navigate('/device-reopened')
  assert.equal(reopened, nativeUA)
  assert.equal(reopenedText, nativeText)
})

test('display raster follows fractional and 2x monitor scale without changing CSS picks or evidence', async t => {
  const base = await fixture(t)
  const child = launch(await profile(t))
  const viewport = { width: 321, height: 201 }
  const bytes = frame => Buffer.from(frame.png, 'base64')
  const getFrame = (from, width, height) => waitFor(() => child.events.slice(from).find(e =>
    e.session === 'tab-a' && e.event === 'frame' && e.data.width === width && e.data.height === height)?.data)
  const assertFrame = (frame, width, height, css = viewport) => {
    assert.deepEqual(frame.viewport, css)
    const png = bytes(frame)
    assert.equal(png.readUInt32BE(16), width)
    assert.equal(png.readUInt32BE(20), height)
  }
  // A resize can precede page creation. Keep its scale through launch and restart.
  assert.deepEqual(await child.call('resize', { ...viewport, scale: 1.25 }), viewport)
  await child.call('visibility', { visible: true })
  await child.call('navigate', { url: base + '/design-targets' })
  const mark = child.events.length
  assertFrame(await getFrame(0, 401, 251), 401, 251)
  const before = (await child.call('snapshot')).elements.find(el => el.selector === '#outer').rect
  assert.deepEqual(before, { x: 60, y: 70, width: 180, height: 72 })
  const x = 61, y = 72
  await child.call('inspect', { enabled: true })
  const first = await child.call('pointer', { kind: 'click', x, y, viewport })
  assert.deepEqual(first.element.rect, before)
  assert.deepEqual(first.viewport, viewport)
  assert.equal(first.screenshot.width, 180)
  await child.call('inspect', { enabled: false })

  await child.call('resize', { ...viewport, scale: 2 })
  assertFrame(await getFrame(mark, 642, 402), 642, 402)
  const second = await child.call('pick', { x, y })
  assert.deepEqual(second.element.rect, before)
  assert.deepEqual(await readFile(second.screenshot.path), await readFile(first.screenshot.path))
  const clipped = await child.call('screenshot', { rect: { x: -1.25, y: 4.5, width: 41, height: 21 } })
  assert.deepEqual([clipped.width, clipped.height], [40, 22])

  await child.call('visibility', { visible: false })
  await child.call('restart')
  const restarting = child.events.length
  await child.call('visibility', { visible: true })
  assertFrame(await getFrame(restarting, 642, 402), 642, 402)
  const resized = { width: 440, height: 300 }
  const resizing = child.events.length
  await child.call('resize', { ...resized, scale: 1.5 })
  assertFrame(await getFrame(resizing, 660, 450), 660, 450, resized)
  assert.equal((await child.call('snapshot')).elements.find(el => el.selector === '#outer').rect.x, 20)

  await child.call('visibility', { visible: false })
  const hidden = child.events.length
  await child.call('resize', { ...resized, scale: 2 })
  await delay(300)
  assert.equal(child.events.slice(hidden).some(e => e.event === 'frame'), false)
  await child.call('visibility', { visible: true })
  assertFrame(await getFrame(hidden, 880, 600), 880, 600, resized)
})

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

test('restores private cookies and the committed URL after restart, not a closed tab, until data is cleared', async t => {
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
  await second.call('navigate', { url: url + '/storage' })
  assert.equal((await second.call('navigate', { url: url + '/storage' })).title, 'Stored')
  assert.deepEqual(await second.call('clearData', { data: 'site' }), { ok: true, openPagesOnly: true })
  assert.equal((await second.call('navigate', { url: url + '/cookie' })).title, 'No cookie')
  assert.equal((await second.call('navigate', { url: url + '/storage' })).title, 'Empty')
  assert.deepEqual(await second.call('clearData', { data: 'cache' }), { ok: true })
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

test('design hover, nested selection, and live geometry stay on the page without activating it', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url: url + '/design-targets' })
  await child.call('resize', { width: 480, height: 300 })
  await child.call('visibility', { visible: true })
  await child.call('inspect', { enabled: true })
  const selection = (kind, after = 0, tab = 'tab-a') => child.events.slice(after)
    .filter(e => e.session === tab && e.event === 'selection' && e.data.kind === kind).at(-1)?.data
  const pointer = (kind, x = 110, y = 100, extra = {}) => child.call('pointer', { kind, x, y, ...extra })
  await pointer('move')
  const hover = await waitFor(() => selection('hover'))
  assert.equal(hover.element.selector, '#leaf')
  assert.equal(hover.label, 'span#leaf')
  assert.deepEqual(hover.element.rect, { x: 78, y: 92, width: 64, height: 28 })
  assert.deepEqual(hover.viewport, { width: 480, height: 300 })
  let since = child.events.length
  await child.call('key', { kind: 'press', key: 'ArrowUp' })
  assert.equal((await waitFor(() => selection('hover', since))).element.selector, '#outer')
  since = child.events.length
  await child.call('key', { kind: 'press', key: 'ArrowDown' })
  assert.equal((await waitFor(() => selection('hover', since))).element.selector, '#leaf')
  await pointer('down', 110, 100, { button: 'right' })
  await pointer('up', 110, 100, { button: 'right' })
  assert.equal(selection('pick'), undefined)
  await pointer('down')
  const pick = await pointer('up')
  assert.equal(pick.label, hover.label)
  assert.deepEqual(pick.element.rect, hover.element.rect)
  assert.ok(pick.screenshot)
  assert.deepEqual(pick.viewport, hover.viewport)
  const selectedAt = child.events.length
  await pointer('leave', 0, 0)
  await pointer('move', 30, 22)
  await pointer('click', 30, 22)
  await child.call('key', { kind: 'press', key: 'Enter' })
  await child.call('text', { text: 'should not type into the page' })
  assert.equal(selection('hover', selectedAt), undefined)
  assert.equal(selection('clear', selectedAt), undefined)
  assert.equal(selection('pick', selectedAt), undefined)
  assert.equal((await child.call('snapshot')).elements.find(e => e.tag === 'input').value, '')
  assert.equal((await child.call('console')).some(e => e.text.startsWith('clicked:')), false)
  await pointer('wheel', 110, 100, { deltaY: 42 })
  const scrolled = await waitFor(() => selection('anchor', selectedAt))
  assert.equal(scrolled.element.rect.y, 50)
  await child.call('resize', { width: 380, height: 260 })
  const resized = await waitFor(() => {
    const value = selection('anchor', selectedAt)
    return value?.viewport.width === 380 && value
  })
  assert.equal(resized.element.rect.x, 118)
  await child.call('key', { kind: 'press', key: 'Escape' })
  assert.ok(selection('clear', selectedAt))
  assert.equal((await child.call('state')).inspecting, true)
  await child.call('key', { kind: 'press', key: 'Escape' })
  assert.equal((await child.call('state')).inspecting, false)
  await pointer('click', 140, 58)
  await waitFor(async () => (await child.call('console')).some(e => e.text === 'clicked: leaf'))
})

test('leaving, hiding, and replacing a design session retire its old geometry', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  await child.call('visibility', { visible: true })
  await child.call('inspect', { enabled: true })
  await child.call('pointer', { kind: 'move', x: 20, y: 20 })
  let since = child.events.length
  await child.call('pointer', { kind: 'leave', x: 0, y: 0 })
  const events = () => child.events.slice(since).filter(e => e.event === 'selection')
  assert.deepEqual(events().map(e => e.data.kind), ['leave'])
  await child.call('pointer', { kind: 'click', x: 20, y: 20 })
  since = child.events.length
  await child.call('visibility', { visible: false })
  assert.deepEqual(events().map(e => e.data.kind), ['clear'])
  since = child.events.length
  await child.call('visibility', { visible: true })
  await child.call('restart')
  await child.call('navigate', { url }, 'tab-b')
  await child.call('inspect', { enabled: true }, 'tab-b')
  await child.call('pointer', { kind: 'move', x: 20, y: 20 }, 'tab-b')
  assert.ok(events().some(e => e.session === 'tab-b' && e.data.kind === 'hover'))
  assert.ok(events().every(e => e.session !== 'tab-a' || e.data.kind === 'clear'))
  assert.equal((await child.call('state')).inspecting, false)
})

test('canvas menu follows the pointer and clears its highlight outside the preview', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url: url + '/canvas-menu' })
  const pointer = (kind, y) => child.call('pointer', { kind, x: 20, y })
  const title = async () => (await child.call('snapshot')).title
  await pointer('click', 10)
  await Promise.all([35, 65, 95, 125].map(y => pointer('move', y)))
  assert.equal(await title(), 'Row 4 buttons 0')
  await pointer('leave', 0)
  assert.equal(await title(), 'Outside')
  await pointer('move', 125)
  assert.equal(await title(), 'Row 4 buttons 0')
  // Space is the helper's internal signal for Cmd/Ctrl pass-through.
  await child.call('inspect', { enabled: true })
  await pointer('leave', 0)
  assert.equal(await title(), 'Row 4 buttons 0')
  await child.call('key', { kind: 'down', key: 'space' })
  await pointer('leave', 0)
  assert.equal(await title(), 'Outside')
})

test('design clears a blank hit and keeps the walked target through a small click movement', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url: url + '/design-targets' })
  await child.call('resize', { width: 480, height: 300 })
  await child.call('visibility', { visible: true })
  await child.call('inspect', { enabled: true })
  const pointer = (kind, x, y, modifiers) => child.call('pointer', { kind, x, y, modifiers })
  const up = () => child.call('key', { kind: 'press', key: 'up' })
  await pointer('move', 110, 100)
  await pointer('move', 380, 200)
  const start = child.events.length
  await up()
  assert.equal(child.events.slice(start).some(e => e.data?.kind === 'hover'), false)
  await pointer('move', 110, 100)
  await up()
  await pointer('down', 110, 100, ['alt'])
  await pointer('move', 111, 101)
  const pick = await pointer('up', 111, 101)
  assert.equal(pick.element.selector, '#outer')
  assert.equal(pick.modifiers.alt, true)
})

async function checkCanvasWheel(child, deltaX, deltaY, ctrl = false) {
  const before = (await child.call('snapshot')).title
  await child.call('pointer', {
    kind: 'wheel', x: 20, y: 10, deltaX, deltaY, modifiers: ctrl ? ['control'] : [],
  })
  const received = await waitFor(async () => {
    const { title } = await child.call('snapshot')
    return title !== before && title.includes('/') && title
  })
  const [dx, dy, held] = received.split('/')
  // Chromium stores scaled deltas as single-precision numbers.
  assert.ok(Math.abs(Number(dx) - deltaX) < 0.00001, `wheel x expected ${deltaX}, got ${received}`)
  assert.ok(Math.abs(Number(dy) - deltaY) < 0.00001, `wheel y expected ${deltaY}, got ${received}`)
  assert.equal(held, String(ctrl))
}

test('canvas receives double click, auto-repeat and two-axis modified wheel', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url: url + '/canvas-menu' })
  const title = async () => (await child.call('snapshot')).title
  for (const count of [1, 2]) {
    for (const kind of ['down', 'up']) await child.call('pointer', { kind, x: 20, y: 10, count })
  }
  assert.equal(await title(), 'Double')
  for (const kind of ['down', 'down', 'up']) await child.call('key', { kind, key: 'ArrowDown' })
  assert.equal(await title(), 'ArrowDown held')
  await checkCanvasWheel(child, 12, -7, true)
})

test('fractional diagonal wheel motion reaches the canvas in CSS pixels at every preview density', async t => {
  const url = await fixture(t)
  for (const hostScale of [1, 1.5, 2]) {
    const child = launch(await profile(t), hostScale)
    await child.call('navigate', { url: url + '/canvas-menu' })
    let deltaX = 0
    const check = async () => {
      // Distinct values prevent the previous event from satisfying this check.
      deltaX += 0.125
      await checkCanvasWheel(child, deltaX, -0.75)
    }
    await check()
    for (const dpr of [1, 1.5, 2, 0]) {
      await child.call('emulation', { enabled: true, width: 480, height: 320, dpr })
      await check()
    }
    await child.call('emulation', { enabled: false })
    await check()
    await child.call('resize', { width: 500, height: 340, scale: 1 })
    await check()
  }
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

test('automatic element PNG and viewport pixels stay clean with design outlines and pins', async t => {
  const base = await fixture(t)
  const url = base + '/design-targets'
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  await child.call('resize', { width: 480, height: 300 })
  await child.call('visibility', { visible: true })
  const leaf = (await child.call('snapshot')).elements.find(e => e.selector === '#outer')
  const viewBefore = await child.call('screenshot')
  const regionBefore = await child.call('screenshot', { rect: leaf.rect })
  await child.call('inspect', { enabled: true })
  await child.call('pointer', { kind: 'move', x: 30, y: 80 })
  const pick = await child.call('pointer', { kind: 'click', x: 30, y: 80 })
  assert.equal(pick.element.selector, '#outer')
  await child.call('annotations', {
    url, selected: [pick.element], pins: [{ ...pick.element, id: 'one', number: 1, kind: 'element' }],
  })
  const nested = await child.call('pointer', { kind: 'click', x: 110, y: 100, modifiers: ['shift'] })
  assert.equal(nested.element.selector, '#leaf')
  const grouped = await child.call('screenshot', { url, selected: [pick, nested].map(({ element, id }) => ({
    selector: element.selector, selectionId: id,
  })) })
  const viewAfter = await child.call('screenshot')
  assert.deepEqual(await readFile(pick.screenshot.path), await readFile(regionBefore.path))
  assert.deepEqual(await readFile(grouped.path), await readFile(regionBefore.path))
  assert.deepEqual(await readFile(viewAfter.path), await readFile(viewBefore.path))
  assert.equal((await child.call('console')).some(e => e.text.startsWith('clicked:')), false)
  assert.equal((await child.send('annotations', { url, pins: [], selected: [], localOnly: true })).ok, false)
})
test('agent mode requires a visible loopback tab and stops a non-loopback redirect', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('navigate', { url })
  assert.equal((await child.send('snapshot', { localOnly: true })).ok, false)
  await child.call('visibility', { visible: true })
  assert.match((await child.call('snapshot', { localOnly: true })).url, /127\.0\.0\.1/)
  const agent = await readFile(new URL('../src/browser/agent.js', import.meta.url), 'utf8')
  const readPage = await readFile(new URL('../src/browser/read_page.js', import.meta.url), 'utf8')
  const act = async args => JSON.parse(await child.call('script', {
    localOnly: true, restrict: true,
    expression: `(${agent})(${args.op === 'snapshot' ? readPage : 'null'}, ${JSON.stringify(args)}, null)`,
  }))
  const { elements } = await act({ op: 'snapshot' })
  const ref = selector => elements.find(element => element.selector === selector).ref
  assert.deepEqual(await act({ op: 'type', ref: ref('#editor'), text: 'typed' }), {})
  assert.deepEqual(await act({ op: 'click', ref: ref('#inspect-me') }), {})
  assert.deepEqual(await act({ op: 'probe', selector: '#inspect-me', text: 'Clicked' }), { done: true })
  assert.equal((await child.call('script', { localOnly: true, expression: 'document.getElementById("editor").value' })), 'typed')
  assert.match((await act({ op: 'click', ref: 'e999' })).error, /Unknown ref e999/)
  assert.match((await child.send('script', { localOnly: true, expression: '1 +' })).error, /SyntaxError/)
  assert.match((await act({ op: 'evaluate', limit: 100, expression: '1)+(2' })).error, /SyntaxError/)
  assert.match((await act({ op: 'scroll', ref: ref('#inspect-me'), dy: 10 })).error, /does not scroll/)
  assert.match((await child.send('script', { localOnly: true, expression: 'while (true) {}', timeout: 300 })).error, /terminated/i)
  assert.equal(await child.call('script', { localOnly: true, expression: '1 + 1' }), 2)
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

test('backpressure on a large display frame does not block real page input', async t => {
  let sawKey = false
  const url = await fixture(t, path => { if (path === '/ping?pipe-input') sawKey = true })
  const child = launch(await profile(t))
  await child.call('visibility', { visible: true })
  await child.call('navigate', { url: `${url}/pipe-input` })
  await waitFor(() => child.events.some(e => e.event === 'frame'))
  const paused = child.pauseOnLargeOutput()
  const paint = child.call('key', { kind: 'press', key: 'a' })
  const resume = await paused
  const input = child.call('key', { kind: 'press', key: 'b' })
  try {
    // The fixture proves receipt independently of the pipe carrying replies.
    await waitFor(() => sawKey)
  } finally {
    resume()
    await Promise.all([paint, input])
  }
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

test('preview input gets through a cold dock open without overtaking dock keys', async t => {
  const url = await fixture(t)
  const child = launch(await profile(t))
  await child.call('visibility', { visible: true })
  const order = []
  // The open still needs to wait for the navigation submitted before it.
  await Promise.all([
    child.call('navigate', { url: `${url}/dock-order` }),
    child.call('devtoolsOpen').then(() => order.push('dock opened')),
    child.call('key', { kind: 'press', key: 'a' }).then(() => order.push('preview key')),
    child.call('devtoolsKey', { kind: 'press', key: 'Escape' }),
    child.call('devtoolsText', { text: 'document.title += " through dock"' }),
    child.call('devtoolsKey', { kind: 'press', key: 'Enter' }),
  ])
  assert.deepEqual(order, ['preview key', 'dock opened'])
  await waitFor(async () => (await child.call('state')).title === 'a through dock')

  await child.call('resize', { width: 800, height: 600, scale: 1.5 })
  const viewport = { width: 800, height: 600 }
  await Promise.all([
    child.call('pointer', { kind: 'down', x: 70, y: 60, viewport }),
    child.call('pointer', { kind: 'up', x: 70, y: 60, viewport }),
    child.call('text', { text: 'a' }),
    child.call('text', { text: 'b' }),
    child.call('key', { kind: 'down', key: 'ArrowLeft' }),
    child.call('key', { kind: 'up', key: 'ArrowLeft' }),
  ])
  assert.equal((await child.call('state')).title, 'pointerdown/focus/pointerup/click/a/ab/keydown/keyup')

  const closing = []
  await Promise.all([
    child.call('devtoolsClose').then(() => closing.push('dock closed')),
    child.call('key', { kind: 'press', key: 'b' }).then(() => closing.push('preview key')),
  ])
  assert.deepEqual(closing, ['dock closed', 'preview key'])
  assert.equal((await child.call('state')).title, 'pointerdown/focus/pointerup/click/a/ab/keydown/keyup/keydown/abb/keyup')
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

test('clipboard copy, cut, and paste work in inputs, textareas, and contenteditable', async t => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.end(`<!doctype html><meta charset="utf-8"><body style="margin:0;padding:8px">
      <input id="inp" style="display:block;width:220px;height:28px" value="HelloCopy">
      <textarea id="area" style="display:block;width:220px;height:36px">CutThisValue</textarea>
      <div id="ce" contenteditable="true" style="width:220px;height:28px;border:1px solid #999"></div>
    </body>`)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}/`
  const child = launch(await profile(t))
  t.after(() => child.stop())
  await child.call('visibility', { visible: true })
  await child.call('resize', { width: 400, height: 300, scale: 1 })
  await child.call('navigate', { url })

  const snap = await child.call('snapshot')
  const rectOf = sel => snap.elements.find(e => e.selector === sel).rect
  const focusEl = async sel => {
    const r = rectOf(sel)
    await child.call('pointer', { kind: 'click', x: r.x + 12, y: r.y + 12 })
  }

  const selectAllMod = process.platform === 'darwin' ? 'meta' : 'control'

  // Copy from <input>
  await focusEl('#inp')
  await child.call('key', { kind: 'press', key: 'a', modifiers: [selectAllMod] })
  const copied = await child.call('clipboard', { action: 'copy' })
  assert.equal(copied.text, 'HelloCopy')

  // Paste into <input> (replacing selection)
  await child.call('clipboard', { action: 'paste', text: 'PastedInput' })
  assert.equal((await child.call('snapshot')).elements.find(e => e.selector === '#inp').value, 'PastedInput')

  // Cut from <textarea>
  await focusEl('#area')
  await child.call('key', { kind: 'press', key: 'a', modifiers: [selectAllMod] })
  const cut = await child.call('clipboard', { action: 'cut' })
  assert.equal(cut.text, 'CutThisValue')
  assert.equal((await child.call('snapshot')).elements.find(e => e.selector === '#area').value, '')

  // Paste into [contenteditable]
  await focusEl('#ce')
  await child.call('clipboard', { action: 'paste', text: 'EditablePaste' })
  assert.equal((await child.call('snapshot')).elements.find(e => e.selector === '#ce').text, 'EditablePaste')

  // Select All via clipboard action highlights all text inside focused <input> and [contenteditable]
  await focusEl('#inp')
  await child.call('clipboard', { action: 'selectAll' })
  const allInput = await child.call('clipboard', { action: 'copy' })
  assert.equal(allInput.text, 'PastedInput')

  await focusEl('#ce')
  await child.call('clipboard', { action: 'selectAll' })
  const allEditable = await child.call('clipboard', { action: 'copy' })
  assert.equal(allEditable.text, 'EditablePaste')
})
