import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserController } from './controller.mjs'

test('a terminal can use its own offscreen loopback preview without streaming it', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'kavex-browser-owner-'))
  const server = createServer((req, res) => res.end('<title>Worker</title><p>Local preview</p>'))
  const frames = []
  const browser = new BrowserController({ profile, emit(id, event) { if (event === 'frame') frames.push(id) } })
  t.after(async () => {
    try { await browser.dispose() } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/`
  const call = (method, params) => browser.request('worker', method, params)
  const owner = { localOnly: true, _ownerOpen: true }
  await assert.rejects(call('navigate', { url, localStartup: true }), /visible loopback/)
  assert.equal((await call('navigate', { url, localStartup: true, _ownerOpen: true })).title, 'Worker')
  await assert.rejects(call('state', { localOnly: true }), /visible loopback/)
  assert.match((await call('snapshot', owner)).text, /Local preview/)
  await assert.rejects(call('navigate', { ...owner, url: 'https://example.com' }), /visible loopback/)
  assert.equal((await call('state', owner)).url, url)
  assert.deepEqual(frames, [])
  await call('close', owner)
})

test('a target-blank link keeps the opener and adopts the live Chromium page without a second load', async t => {
  const profile = await mkdtemp(join(tmpdir(), 'kavex-browser-tabs-'))
  let visits = 0
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/child') {
      visits++
      return res.end('<title>Child</title><input aria-label="Child field" value="retained">')
    }
    res.end('<title>Opener</title><a style="display:block;width:100px;height:40px" href="/child" target="_blank">Open child</a>')
  })
  const events = []
  const browser = new BrowserController({ profile, emit(id, event, data) { events.push({ id, event, data }) } })
  t.after(async () => {
    try { await browser.dispose() } finally {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 })
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}`
  const call = (id, method, params = {}) => browser.request(id, method, params)
  await call('opener', 'visibility', { visible: true })
  assert.equal((await call('opener', 'navigate', { url })).title, 'Opener')
  await call('opener', 'pointer', { kind: 'down', x: 25, y: 15 })
  await call('opener', 'pointer', { kind: 'up', x: 25, y: 15 })
  let popup
  for (let tries = 0; tries < 80 && !popup; tries++) {
    popup = events.find(e => e.id === 'opener' && e.event === 'popup')?.data
    if (!popup) await delay(50)
  }
  assert.ok(popup?.activate, 'target-blank opened a foreground tab')
  await call('opener', 'visibility', { visible: false })
  await call('child', 'visibility', { visible: true })
  assert.match((await call('child', 'adopt', { token: popup.token })).url, /\/child$/)
  assert.equal((await call('child', 'snapshot')).elements.find(el => el.tag === 'input')?.value, 'retained')
  assert.equal(visits, 1)
  assert.equal((await call('opener', 'state')).url, url + '/')
  await assert.rejects(call('opener', 'history', { localOnly: true }), /visible loopback/)
  await call('child', 'close')
  assert.equal((await call('child', 'state')).url, 'about:blank')
})
