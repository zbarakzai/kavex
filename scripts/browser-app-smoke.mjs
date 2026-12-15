// Stage browser-helper beside the Kavex binary and run this with browser-helper/node.
// Launches Kavex with a disposable home, core, and HTTP server; no OS input or
// screen capture.
import assert from 'node:assert/strict'
import { assertRoundedPromptBars, codexFixture } from './terminal-bars-smoke.mjs'
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { access, mkdir, mkdtemp, open, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const pageColor = [229, 29, 159]
const buttonColor = [19, 221, 153]
const title = 'Kavex Browser app smoke'
const label = 'Pick this smoke button'
const selector = '#smoke-button'
const buttonRect = { x: 16, y: 16, width: 128, height: 64 }
const css = (color) => `rgb(${color.join(',')})`
const fixture = `<!doctype html>
  <meta charset="utf-8">
  <title>${title}</title>
  <style>
    html { background: ${css(pageColor)}; }
    button { appearance: none; position: absolute; left: ${buttonRect.x}px; top: ${buttonRect.y}px;
             width: ${buttonRect.width}px; height: ${buttonRect.height}px; border: 0; background: ${css(buttonColor)};
             color: black; font: 14px sans-serif; }
  </style>
  <button id="smoke-button">${label}</button>
  <p style="position:absolute;top:100px" id="instance"></p>
  <script>document.querySelector('#instance').textContent = 'Instance ' + crypto.randomUUID()</script>`

function pixelsNear(image, color, minimum) {
  let matches = 0
  for (let i = 0; i < image.data.length; i += 4) {
    if (image.data[i + 3] === 255 &&
        color.every((channel, j) => Math.abs(image.data[i + j] - channel) <= 12) &&
        ++matches >= minimum) return true
  }
  return false
}

async function smoke(kavex, hc) {
  await Promise.all([access(kavex), access(hc)])
  // Reuse the PNG decoder in this checkout's lockfile-pinned Playwright.
  const require = createRequire(join(dirname(process.execPath), 'main.mjs'))
  const { PNG } = require('playwright-core/lib/utilsBundle')
  const image = async (path) => PNG.sync.read(await readFile(path))
  const painted = (png) => pixelsNear(png, pageColor, 512) && pixelsNear(png, buttonColor, 512)

  // macOS Unix sockets have a short path limit. Don't put the app home under
  // RUNNER_TEMP, which can be nested and long. mkdtemp makes both paths ours.
  const root = await mkdtemp('/tmp/kavex-browser-')
  const session = basename(root).toLowerCase()
  const home = join(root, 'app')
  // No inherited HC socket, Browser overrides, user configs or credentials.
  const env = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
    XDG_CACHE_HOME: join(root, 'cache'),
    XDG_DATA_HOME: join(root, 'data'),
    TMPDIR: join(root, 'tmp'),
    SHELL: '/bin/sh',
    HC_SESSION: session,
    HC_SOCKET: join(root, 'hc.sock'),
    HERDR_APP_HOME: home,
    HERDR_APP_NO_SOUND: '1',
    RUST_BACKTRACE: '1',
  }

  const run = async (bin, args, timeout = 10_000, caller = env) => {
    try {
      const { stdout } = await exec(bin, args, { cwd: root, env: caller, timeout })
      return stdout.trim()
    } catch (error) {
      const detail = [error.stdout, error.stderr].filter(Boolean).join('\n').trim() || error.message
      throw new Error(`${basename(bin)} ${args.join(' ')}: ${detail}`)
    }
  }
  const json = async (...args) => JSON.parse(await run(kavex, args))
  const from = async (terminal, ...args) => {
    assert(terminal, 'missing caller terminal')
    return JSON.parse(await run(kavex, args, 30_000, { ...env, HC_TERMINAL_ID: terminal }))
  }
  let app
  let exited
  let appDone
  let coreAttempted = false
  const appLog = join(root, 'app.log')
  const tokenPath = `/fixture-${randomUUID()}`
  let hits = 0
  const server = createServer((request, response) => {
    if (request.method !== 'GET' || request.url !== tokenPath) {
      response.writeHead(404).end()
      return
    }
    ++hits
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(fixture)
  })
  const until = async (description, check) => {
    const deadline = performance.now() + 30_000
    let detail
    do {
      if (exited) throw new Error(`Kavex exited waiting for ${description}: ${exited}`)
      try {
        return await check()
      } catch (error) {
        detail = error.message
      }
      await sleep(200)
    } while (performance.now() < deadline)
    throw new Error(`Timed out waiting for ${description}: ${detail}`)
  }

  let failure
  try {
    for (const dir of [home, env.HOME, env.TMPDIR, join(env.XDG_CONFIG_HOME, 'herdr-core')]) {
      await mkdir(dir, { recursive: true })
    }
    const diagnosticMod = join(home, 'mods', 'test-render-failure')
    await mkdir(diagnosticMod, { recursive: true })
    await writeFile(join(diagnosticMod, 'mod.json'), JSON.stringify({ place: 'none', overlay: { kind: 'dialog', modal: true, width: 1, height: 1, frame: 'none' } }))
    await writeFile(join(diagnosticMod, 'main.js'), `import { View, div } from "gpui-kit";
      export default class extends View {
        init(props, cx) {
          cx.timer.after(1000, cx => { this.failed = true; cx.notify(); });
        }
        render() {
          if (this.failed) throw new Error("test render interrupted");
          return div().size_full().bg("#a91ac5");
        }
      }`)
    await writeFile(join(env.XDG_CONFIG_HOME, 'herdr-core/config.toml'), 'notes = false\n')
    await writeFile(join(home, 'settings.json'), JSON.stringify({ core: hc }))
    await writeFile(join(home, 'shared.json'), JSON.stringify({
      layout: 'main', 'frame.welcomed': 'skipped', 'usage.enabled': false, 'skills.checks': false,
    }))
    await new Promise((ready, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', ready)
    })
    const url = `http://127.0.0.1:${server.address().port}${tokenPath}`

    console.log(`Starting isolated core ${session} (${await run(hc, ['--version'])})`)
    coreAttempted = true
    await run(hc, ['server', 'start'], 25_000)
    await run(hc, ['server', 'status', '--json'])
    const log = await open(appLog, 'w')
    try {
      app = spawn(kavex, [], { cwd: root, env, stdio: ['ignore', log.fd, log.fd] })
      appDone = new Promise((done) => {
        const finish = (result) => { exited = result; done() }
        app.once('exit', (code, signal) => finish(signal ?? `exit ${code}`))
        app.once('error', (error) => finish(error.message))
      })
    } finally {
      await log.close()
    }

    await until('the Kavex main window', async () => {
      const status = await json('status')
      assert.equal(status.layout, 'main', JSON.stringify(status))
    })
    const windowShot = join(root, 'window.png')
    const captureWindow = async () => {
      assert.equal(await run(kavex, ['shot', windowShot]), windowShot)
      return image(windowShot)
    }
    assert.equal(painted(await until('the first native frame', captureWindow)), false,
      'the fixture colors must not already be in the window')

    const firstOwner = await json('do', 'space.new', JSON.stringify({ name: 'Browser ownership', folder: root, argv: codexFixture() }))
    for (const appearance of ['light', 'dark']) {
      await writeFile(join(home, 'settings.json'), JSON.stringify({ core: hc, appearance }))
      await until('rounded prompt bars in ' + appearance, async () => assertRoundedPromptBars(await captureWindow(), appearance))
    }
    console.log('Verified rounded submitted messages and input pixels in light and dark')
    console.log(`Opening ${url} in Kavex`)
    assert.equal((await json('do', 'browser.open', '--url', url)).slot, 'browser')
    const preview = await until('a visible Browser preview with the fixture title', async () => {
      const listed = await json('browser', 'list')
      const found = listed.find(({ state }) => state.url === url)
      assert(found && !found.state.loading && !found.state.error && found.state.title === title,
        JSON.stringify(listed))
      assert(found.session, 'the visible preview has no session ID')
      return found.session
    })
    assert(hits > 0, 'Chromium did not request the owned fixture')
    const browser = (method, params = {}) => json('browser', method, JSON.stringify({ session: preview, ...params }))
    const snapshot = await browser('snapshot')
    assert.equal(snapshot.url, url)
    assert.equal(snapshot.title, title)
    const target = snapshot.elements.find(({ selector: item }) => item === selector)
    assert(target, 'the preview is missing the fixture button')
    assert.equal(target.text, label)
    assert.deepEqual(target.rect, buttonRect)

    // A DOM snapshot alone could pass with a blank GPUI Browser surface.
    await until('the fixture pixels in the native Kavex window', async () => {
      assert(painted(await captureWindow()), 'native screenshot does not contain both fixture colors')
    })
    console.log('Native Kavex window contains the Browser fixture colors')

    assert.equal((await browser('inspect', { enabled: true })).inspecting, true)
    const { x, y, width, height } = target.rect
    const picked = await browser('pick', { x: x + width / 2, y: y + height / 2 })
    assert.equal(picked.kind, 'pick')
    assert.equal(picked.element.selector, selector)
    assert.equal(picked.element.tag, 'button')
    assert.equal(picked.element.text, label)
    assert.deepEqual(picked.element.rect, buttonRect)
    const shot = picked.screenshot
    assert.equal(shot?.mimeType, 'image/png')
    assert.deepEqual([shot.width, shot.height], [width, height])
    const evidenceDir = await realpath(join(home, 'browser', 'evidence'))
    const evidence = await realpath(shot.path)
    assert.equal(dirname(evidence), evidenceDir, `unexpected evidence path: ${relative(home, evidence)}`)
    const png = await image(evidence)
    assert.deepEqual([png.width, png.height], [width, height])
    assert(pixelsNear(png, buttonColor, width * height / 2), 'pick PNG does not show the fixture button')
    console.log(`Picked ${selector} and verified its ${width}x${height} PNG`)

    await browser('inspect', { enabled: false })
    const firstDocument = (await browser('snapshot')).text
    assert.match(firstDocument, /Instance [a-f0-9-]+/)
    const emptyOwner = () => until('an unopened owner hides Browser', async () => {
      assert.deepEqual(await json('browser', 'list'), [])
    })
    const activeSession = (expected) => until('the owner has its loaded Browser', async () => {
      const rows = await json('browser', 'list')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].state.url, url)
      assert.equal(rows[0].state.loading, false)
      // The previous owner can remain visible while the selection reaches the
      // Browser mod. All fixtures share a URL, so wait for identity as well.
      if (expected) assert.equal(rows[0].session, expected)
      return rows[0].session
    })
    const other = await json('do', 'tab.new', JSON.stringify({ name: 'Second owner', folder: root }))
    await emptyOwner()
    await json('do', 'browser.open', '--url', url)
    const secondPreview = await activeSession()
    assert.notEqual(secondPreview, preview)
    assert.notEqual((await json('browser', 'snapshot', JSON.stringify({ session: secondPreview }))).text, firstDocument)
    const worker = await json('do', 'space.new', JSON.stringify({ name: 'Other space', folder: root, background: true }))
    const foreground = (await json('browser', 'snapshot')).text
    const asWorker = (...args) => from(worker.terminal, ...args)
    assert.deepEqual(await asWorker('browser', 'list'), [])
    await asWorker('do', 'browser.open', '--url', url)
    const thirdPreview = await until('the agent can inspect its own page offscreen', async () => {
      const rows = await asWorker('browser', 'list')
      assert.equal(rows.length, 1)
      assert.equal(rows[0].state.title, title)
      assert.equal(rows[0].state.loading, false)
      return rows[0].session
    })
    assert(![preview, secondPreview].includes(thirdPreview))
    const workerDocument = (await asWorker('browser', 'snapshot')).text
    assert.match(workerDocument, /Instance [a-f0-9-]+/)
    assert.notEqual(workerDocument, foreground)
    await assert.rejects(asWorker('browser', 'state', '--session', secondPreview), /no active Browser preview/)
    await assert.rejects(from(other.terminal, 'browser', 'state', '--session', thirdPreview), /no active Browser preview/)
    assert.equal((await json('status')).space, firstOwner.space)
    assert.equal(await activeSession(), secondPreview)
    assert.equal((await json('browser', 'snapshot')).text, foreground)
    await json('do', 'space.select', JSON.stringify({ id: worker.space }))
    await activeSession(thirdPreview)
    assert.equal((await json('browser', 'snapshot')).text, workerDocument)
    const loads = hits
    await json('do', 'space.select', JSON.stringify({ id: firstOwner.space }))
    for (let i = 0; i < 3; i++) {
      await json('do', 'tab.select', JSON.stringify({ id: firstOwner.tab }))
      await activeSession(preview)
      assert.equal((await browser('snapshot')).text, firstDocument)
      await json('do', 'tab.select', JSON.stringify({ id: other.tab }))
      await activeSession(secondPreview)
    }
    assert.equal(hits, loads, 'switching owners reloaded a live document')
    await asWorker('browser', 'close')
    assert.deepEqual(await asWorker('browser', 'list'), [])
    assert.equal(await activeSession(), secondPreview)
    assert.equal((await json('browser', 'snapshot')).text, foreground)
    await json('do', 'layout.hide', JSON.stringify({ id: 'panel' }))
    await emptyOwner()
    await json('do', 'tab.select', JSON.stringify({ id: firstOwner.tab }))
    await activeSession(preview)
    await json('do', 'tab.select', JSON.stringify({ id: other.tab }))
    await emptyOwner()
    await json('do', 'mod.open', JSON.stringify({ name: 'test-render-failure' }))
    await until('a render failure toast over the last working view', async () => {
      assert.equal((await json('status')).overlays.filter(name => name === 'toast').length, 1)
      const shot = await captureWindow()
      assert(pixelsNear(shot, [169, 26, 197], 4096))
      const topCenter = 4 * (shot.width * 5 + Math.floor(shot.width / 2))
      assert.notDeepEqual([...shot.data.subarray(topCenter, topCenter + 3)], [169, 26, 197],
        'the full-window dialog must leave the native title bar clear')
    })
    await until('the diagnostic expires without reopening', async () => {
      assert(!(await json('status')).overlays.includes('toast'))
    })
    await assert.rejects(access(join(home, 'telemetry')), { code: 'ENOENT' })
    console.log('Browser ownership: distinct sessions, retained documents, no switch reloads, local visibility')
  } catch (error) {
    failure = error
  } finally {
    if (app && exited) {
      failure ??= new Error(`Kavex exited unexpectedly: ${exited}`)
    } else if (app) {
      // Quitting through the app lets it shut down its Browser helper.
      await run(kavex, ['do', 'app.quit'], 5_000).catch(() => {})
      await Promise.race([appDone, sleep(3_000, null, { ref: false })])
      if (!exited) {
        failure ??= new Error('Kavex did not quit via its control command')
        app.kill()
        await Promise.race([appDone, sleep(2_000, null, { ref: false })])
        if (!exited) {
          app.kill('SIGKILL')
          await appDone
        }
      }
      if (app.exitCode !== 0) failure ??= new Error(`Kavex quit with ${exited}`)
    }
    if (coreAttempted) {
      try {
        await run(hc, ['server', 'stop'], 20_000)
      } catch (error) {
        console.error(error.message)
        failure ??= error
      }
    }
    if (server.listening) {
      await new Promise((closed) => {
        server.close(closed)
        server.closeAllConnections()
      })
    }
    if (failure) {
      const log = await readFile(appLog, 'utf8').catch(() => '')
      if (log) console.error(log.slice(-12_000))
    }
    await rm(root, { recursive: true, force: true })
  }
  if (failure) throw failure
}

const [bin, core] = process.argv.slice(2)
if (process.platform !== 'darwin' || !bin || !core) {
  console.error('usage on macOS: browser-helper/node scripts/browser-app-smoke.mjs <kavex-binary> <herdr-core-binary>')
  process.exitCode = 2
} else {
  await smoke(resolve(bin), resolve(core)).catch((error) => {
    console.error(error)
    process.exitCode = 1
  })
}
