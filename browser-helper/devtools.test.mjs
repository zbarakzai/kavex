import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright-core'
import { BrowserController } from './controller.mjs'
import { chromiumExecutable, devToolsCommand, devToolsLocal, devToolsTarget, openDevTools } from './devtools.mjs'
import { bundledFrontend } from './devtools-assets.mjs'
import { emulationSettings, PageContext } from './page-context.mjs'

async function expectEventually(predicate, timeout = 12_000, label = 'DevTools result') {
  const expires = Date.now() + timeout
  while (Date.now() < expires) {
    if (await predicate()) return
    await delay(75)
  }
  assert.fail(`Timed out waiting for ${label}`)
}

function latch() {
  let release
  const promise = new Promise(resolve => { release = resolve })
  return { promise, release }
}

test('DevTools cannot create an absent tab or be called by an agent', async () => {
  const controller = new BrowserController({ emit: () => {} })
  await assert.rejects(async () => controller.request('missing', 'devtoolsOpen', {}), /visible.*preview/i)
  await assert.rejects(async () => controller.request('missing', 'devtoolsOpen', { localOnly: true }), /agent actions/i)
  await assert.rejects(async () => controller.request('missing', 'devtoolsOpen', { localStartup: true }), /agent actions/i)
  assert.equal(await controller.request('missing', 'devtoolsClose', {}), null)
  assert.throws(() => controller.request('missing:devtools', 'state', {}), /surface/i)
  await controller.dispose()
})

test('the dock protocol cannot attach sibling tabs, open browser controls or navigate off loopback', () => {
  const send = (method, params = {}) => devToolsCommand(method, params, 'preview', id => id === 'child')
  assert.equal(devToolsLocal('https://[::1]:1234/'), true)
  assert.equal(devToolsLocal('https://localhost@example.test/'), false)
  assert.equal(devToolsLocal('https://alice@localhost/'), false)
  assert.equal(devToolsTarget('https://example.test/'), true)
  for (const url of ['about:blank', 'file:///tmp/index.html', 'https://alice@example.test/',
    'https://devtools.kavex.invalid:8443/', 'http://devtools.kavex.invalid./inspector.html']) {
    assert.equal(devToolsTarget(url), false, url)
  }
  assert.equal(send('DOM.getDocument'), true)
  assert.equal(send('Target.setAutoAttach', { flatten: true }), true)
  assert.equal(send('Target.detachFromTarget', { sessionId: 'child' }), true)
  assert.equal(send('Target.detachFromTarget', { sessionId: 'sibling' }), false)
  assert.equal(send('Target.getTargetInfo', { targetId: 'other' }), false)
  assert.equal(send('Target.attachToTarget', { targetId: 'other' }), false)
  assert.equal(send('Browser.close'), false)
  assert.equal(send('Network.getCookies', { urls: ['https://other.test/'] }), false)
  assert.equal(send('Network.clearBrowserCache'), false)
  assert.equal(send('Security.setIgnoreCertificateErrors', { ignore: true }), false)
  assert.equal(send('Network.getResponseBody', { requestId: 'own-request' }), true)
  assert.equal(send('Network.getAllCookies'), false)
  assert.equal(send('Network.clearBrowserCookies'), false)
  assert.equal(send('Emulation.setDeviceMetricsOverride'), false)
  assert.equal(send('Page.navigate', { url: 'https://example.test/' }), false)
})

test('the matching headless runtime supplies local DevTools resources without a debug server', async () => {
  const asset = await bundledFrontend(chromiumExecutable())
  assert.match(asset('devtools_app.html').body.toString(), /entrypoints\/devtools_app\/devtools_app\.js/)
  const sdk = asset('core/sdk/sdk.js')
  assert.equal(sdk.contentType, 'text/javascript')
  assert.ok(asset('core/sdk/sdk.js').body === sdk.body, 'repeat requests reuse the decoded immutable asset')
  const encodedSdk = asset.encoded('core/sdk/sdk.js')
  assert.equal(encodedSdk.base64, sdk.body.toString('base64'))
  assert.ok(asset.encoded('core/sdk/sdk.js') === encodedSdk, 'repeat encoded requests reuse the cached base64 asset')
  assert.equal(asset('not-a-bundled-resource'), null)
  assert.equal(asset('../../chrome-headless-shell.exe'), null)
})

test('the helper entrypoint routes a retained manual DevTools dock and keeps it out of agent scope', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kavex-devtools-helper-test-'))
  const server = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<title>DevTools entrypoint</title><button id="proof">Selected preview</button>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  // Chromium resolves .localhost to loopback, but the agent URL allowlist
  // does not accept this hostname. Nothing in this test needs the internet.
  const url = `http://dock-proof.localhost:${server.address().port}/`
  const child = spawn(process.execPath, [fileURLToPath(new URL('./main.mjs', import.meta.url)), '--profile', dir], {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  })
  const exit = once(child, 'exit')
  t.after(async () => {
    child.stdin.end()
    const deadline = setTimeout(() => child.kill(), 10_000)
    try { await exit } finally {
      clearTimeout(deadline)
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    }
  })
  const replies = new Map(), events = []
  let id = 0, stderr = ''
  child.stdin.on('error', () => {})
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-4000) })
  createInterface({ input: child.stdout }).on('line', line => {
    const message = JSON.parse(line)
    if (message.event && ['devtools', 'devtoolsFrame'].includes(message.event)) events.push(message)
    else if (message.id != null) replies.get(message.id)?.(message)
  })
  const request = (method, params = {}, session = 'owner') => new Promise((resolve, reject) => {
    const requestId = ++id
    const timeout = setTimeout(() => {
      replies.delete(requestId)
      reject(new Error(`${method} did not return: ${stderr}`))
    }, 30_000)
    replies.set(requestId, reply => {
      clearTimeout(timeout)
      replies.delete(requestId)
      resolve(reply)
    })
    child.stdin.write(JSON.stringify({ id: requestId, session, method, params }) + '\n')
  })
  const call = async (...args) => {
    const reply = await request(...args)
    assert.equal(reply.ok, true, reply.error)
    return reply.result
  }
  await call('visibility', { visible: true })
  const state = await call('navigate', { url })
  assert.equal(state.url, url)
  assert.equal((await request('state', { localOnly: true })).ok, false)
  assert.equal((await request('devtoolsOpen', { localOnly: true })).ok, false)
  assert.deepEqual(await call('devtoolsOpen'), { surfaceId: 'owner:devtools' })
  // The UI can queue these without any time between them. The first command
  // has to reach the real Console, not its still-loading drawer container.
  await Promise.all([
    call('devtoolsKey', { kind: 'press', key: 'Escape' }),
    call('devtoolsText', { text: 'document.title = "Evaluated on open"' }),
    call('devtoolsKey', { kind: 'press', key: 'Enter' }),
  ])
  await expectEventually(async () => (await call('state')).title === 'Evaluated on open', 5_000,
    'console evaluation immediately after open')
  await call('devtoolsResize', { width: 600, height: 650, scale: 1 })
  await expectEventually(() => events.some(e => e.event === 'devtoolsFrame' && e.session === 'owner' &&
    e.data.width === 600 && e.data.height === 650 && e.data.png), 12_000, 'resized dock frame')

  await call('visibility', { visible: false })
  await call('visibility', { visible: true }, 'sibling')
  const siblingUrl = url.replace('dock-proof.localhost', '127.0.0.1')
  await call('navigate', { url: siblingUrl }, 'sibling')
  assert.equal((await call('state', { localOnly: true }, 'sibling')).url, siblingUrl)
  assert.equal((await request('devtoolsOpen', { localOnly: true }, 'sibling')).ok, false)
  assert.equal((await request('devtoolsKey', { kind: 'press', key: 'Escape' })).ok, false)
  assert.equal(events.some(e => e.session === 'sibling' || (e.event === 'devtools' && !e.data.open)), false)
  const hiddenAt = events.length
  await delay(250)
  assert.equal(events.length, hiddenAt)
  await call('visibility', { visible: false }, 'sibling')
  await call('visibility', { visible: true })
  await expectEventually(() => events.slice(hiddenAt).some(e => e.event === 'devtoolsFrame' && e.session === 'owner'),
    12_000, 'retained dock frame')
  assert.equal(events.filter(e => e.event === 'devtools' && e.data.open).length, 1)

  await call('devtoolsText', { text: 'document.title = "Evaluated through dock"' })
  await call('devtoolsKey', { kind: 'press', key: 'Enter' })
  await expectEventually(async () => (await call('state')).title === 'Evaluated through dock', 12_000,
    'console evaluation through dock input')
  assert.equal((await call('state', {}, 'sibling')).title, 'DevTools entrypoint')
  await call('close')
  await expectEventually(() => events.some(e => e.event === 'devtools' && e.session === 'owner' && !e.data.open),
    12_000, 'dock closes with owner')
})

test('DevTools cancels a pending open when the preview leaves HTTP even if it returns before setup finishes', { timeout: 30_000 }, async t => {
  const executablePath = chromiumExecutable(process.env.KAVEX_TEST_CHROMIUM)
  const dir = await mkdtemp(join(tmpdir(), 'kavex-devtools-open-race-'))
  const server = createServer((_req, res) => res.end('DevTools open race'))
  let preview
  t.after(async () => {
    await preview?.close()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  preview = await chromium.launchPersistentContext(join(dir, 'chromium'), { executablePath, chromiumSandbox: true })
  const target = preview.pages()[0]
  const url = `http://127.0.0.1:${server.address().port}/`
  await target.goto(url)
  const browser = preview.browser()
  const newContext = browser.newContext.bind(browser)
  const creating = latch()
  const resume = latch()
  let context
  browser.newContext = async options => {
    creating.release()
    await resume.promise
    context = await newContext(options)
    return context
  }
  let closed = 0
  const open = () => openDevTools({ target, profile: dir, executablePath, emit: () => {}, onClose: () => { closed++ } })
  const pending = open()
  const cancelled = assert.rejects(pending, /preview|DevTools/i)
  cancelled.catch(() => {})
  try {
    await Promise.race([creating.promise, pending])
    await target.goto('about:blank')
    await target.goto(url)
  } finally {
    resume.release()
    browser.newContext = newContext
  }
  await cancelled
  assert.equal(closed, 1)
  assert.ok(!context || !browser.contexts().includes(context), 'the cancelled private context is disposed')
  await (await open()).close()
  assert.equal(closed, 2)
})

test('the bundled Chromium frontend inspects a real local document, console and request', { timeout: 120_000 }, async t => {
  const executablePath = chromiumExecutable(process.env.KAVEX_TEST_CHROMIUM)
  const dir = await mkdtemp(join(tmpdir(), 'kavex-devtools-test-'))
  let preview
  t.after(async () => {
    await preview?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  })
  preview = await chromium.launchPersistentContext(join(dir, 'chromium'), { executablePath, chromiumSandbox: true })
  const target = preview.pages()[0]
  const server = createServer((req, res) => {
    if (req.url === '/devtools-proof-fetch') return res.end('proof response')
    res.setHeader('Content-Type', 'text/html')
    res.end('<style>#dock-proof-node{color:blue}</style><main><button id="dock-proof-node">Inspect this</button></main>')
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${server.address().port}/`
  await target.emulateMedia({ colorScheme: 'light' })
  await target.goto(url)
  const targetDark = () => target.evaluate(() => matchMedia('(prefers-color-scheme: dark)').matches)
  const originalScheme = await targetDark()
  const view = new PageContext(target, await preview.newCDPSession(target), dir, () => true)
  const device = emulationSettings({ enabled: true, width: 412, height: 915, xray: true })
  await view.emulate(device)
  const emitted = []
  const open = () => openDevTools({ target, profile: dir, executablePath, emit: (...event) => emitted.push(event), onClose: () => {} })
  const dock = await open()
  const frontend = dock.page
  frontend.setDefaultTimeout(8_000)
  assert.notEqual(frontend.context(), target.context())
  const panel = name => frontend.getByRole('tab', { name, exact: true }).first()
  try {
    dock.view.visibility(true)
    await panel('Elements').waitFor()
    await dock.inspect(true)
    await target.locator('#dock-proof-node').click()
    await frontend.locator('.webkit-html-attribute-value').filter({ hasText: 'dock-proof-node' }).first().waitFor()
    await frontend.getByText('element.style', { exact: true }).first().waitFor()
    const screenshot = await frontend.screenshot()
    const darkFraction = await frontend.evaluate(async base64 => {
      const bytes = Uint8Array.fromBase64(base64)
      const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }))
      const { width, height } = bitmap
      const canvas = new OffscreenCanvas(width, height).getContext('2d')
      canvas.drawImage(bitmap, 0, 0)
      const { data } = canvas.getImageData(0, 0, width, height)
      let dark = 0
      for (let i = 0; i < data.length; i += 4) {
        if (Math.max(data[i], data[i + 1], data[i + 2]) < 100) dark++
      }
      return dark / (width * height)
    }, screenshot.toString('base64'))
    assert.ok(darkFraction > 0.75, `the rendered DevTools background is dark (${darkFraction.toFixed(3)} dark pixels)`)
    assert.equal(await targetDark(), originalScheme, 'DevTools does not change the preview color scheme')
    const outline = frontend.getByText('outline-offset', { exact: true }).first()
    await outline.waitFor()
    assert.equal(await target.locator('#dock-proof-node').evaluate(el => getComputedStyle(el).outlineOffset), '-1px')
    await view.emulate({ ...device, xray: false })
    await outline.waitFor({ state: 'hidden' })
    const consoleBounds = await panel('Console').boundingBox()
    assert.ok(consoleBounds)
    await dock.view.pointer({ kind: 'click', x: consoleBounds.x + consoleBounds.width / 2, y: consoleBounds.y + consoleBounds.height / 2 })
    await dock.view.text('document.querySelector("#dock-proof-node").id + "-evaluated"')
    await dock.view.key({ kind: 'press', key: 'Enter' })
    await frontend.locator('.console-user-command-result').filter({ hasText: 'dock-proof-node-evaluated' }).first().waitFor()
    await target.evaluate(() => console.info('dock-proof-console'))
    await frontend.getByText('dock-proof-console', { exact: true }).first().waitFor()
    await panel('Sources').click()
    await frontend.getByRole('tab', { name: 'Page', exact: true }).first().waitFor()
    await panel('Network').click()
    assert.equal(await target.evaluate(async () => (await fetch('/devtools-proof-fetch')).text()), 'proof response')
    await frontend.getByText('devtools-proof-fetch', { exact: true }).first().waitFor()
    await expectEventually(() => emitted.some(([event, data]) => event === 'frame' && data.png))
    assert.deepEqual(await target.evaluate(() => [typeof InspectorFrontendHost, typeof globalThis.chrome?.devtools]), ['undefined', 'undefined'])
  } finally {
    await dock.close()
  }
  assert.ok(frontend.isClosed())
  // Hold only the optional Console warmup on reopen. Elements must be usable
  // independently, while keyboard input must still reach the real prompt.
  const browser = preview.browser()
  const newContext = browser.newContext.bind(browser)
  const warming = latch()
  const resume = latch()
  browser.newContext = async options => {
    const context = await newContext(options)
    const newPage = context.newPage.bind(context)
    context.newPage = async () => {
      const page = await newPage()
      const evaluate = page.evaluate.bind(page)
      page.evaluate = async (fn, ...args) => {
        if (fn.toString().includes('views.view(id).widget()')) {
          warming.release()
          await resume.promise
        }
        return evaluate(fn, ...args)
      }
      return page
    }
    return context
  }
  const pending = open()
  let reopened
  try {
    await Promise.race([warming.promise, pending])
    reopened = await Promise.race([
      pending,
      delay(1000).then(() => assert.fail('Elements open waited for Console warmup')),
    ])
    await reopened.page.getByRole('tab', { name: 'Elements', exact: true, selected: true }).first().waitFor()
    const press = reopened.page.keyboard.press.bind(reopened.page.keyboard)
    const pressed = []
    reopened.page.keyboard.press = (key, ...args) => {
      pressed.push(key)
      return press(key, ...args)
    }
    reopened.view.visibility(true)
    const staleInput = reopened.view.key({ kind: 'press', key: 'Escape' })
    reopened.view.visibility(false)
    reopened.view.visibility(true)
    resume.release()
    await staleInput
    assert.deepEqual(pressed, [], 'a key queued before switching tabs must not reach the restored drawer')
    await reopened.view.key({ kind: 'press', key: 'Escape' })
    await reopened.view.text('document.title = "Evaluated on reopen"')
    await reopened.view.key({ kind: 'press', key: 'Enter' })
    await expectEventually(async () => (await target.title()) === 'Evaluated on reopen', 5_000,
      'console evaluation immediately after reopen')
    await Promise.all([reopened.page.waitForEvent('close'), target.goto('about:blank')])
  } finally {
    browser.newContext = newContext
    resume.release()
    await (reopened ?? await pending.catch(() => null))?.close()
  }
})
