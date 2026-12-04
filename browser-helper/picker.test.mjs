import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { emulationSettings, PageContext } from './page-context.mjs'
import { coalesceQueued } from './controller.mjs'
import { makePin, noteMessage, withFilingScreenshot } from '../defaults/mods/browser/state.js'

async function fixture(t, react = false) {
  const profile = await mkdtemp(join(tmpdir(), 'kavex-picker-test-'))
  const url = 'http://localhost/example'
  let viewport = { width: 480, height: 300 }
  let scroll = 0
  let dpr = 1
  let pageScale = 1
  let duringCrop
  let duringDisplay
  let displayPngSize = () => 24
  const events = [], pageInput = [], frames = [], displayClips = [], metrics = [], touchEvents = []
  const element = (localName, id, parentElement, x, y, width, height) => {
    const node = {
      localName, id, parentElement, innerText: 'Fixture', children: [], attributes: [],
      classList: [], isConnected: true,
      getBoundingClientRect: () => ({ x: x + (viewport.width < 400 ? 40 : 0), y: y - scroll, width, height }),
    }
    parentElement?.children.push(node)
    return node
  }
  const body = element('body', '', null, 0, 0, 500, 800)
  const container = element('button', 'outer', body, 20, 60, 180, 64)
  let leaf = element('span', 'leaf', container, 40, 80, 45, 24)
  const world = createContext({ CSS: { escape: text => text }, scrollX: 0, scrollY: 0, devicePixelRatio: 1,
    getComputedStyle: () => ({ visibility: 'visible', getPropertyValue: name => name === 'display' ? 'block' : '' }), document: {
    body, documentElement: body,
    elementFromPoint: (x, y) => [leaf, container].find(el => {
      const r = el.getBoundingClientRect()
      return el.isConnected && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    }) ?? body,
    querySelector: selector => [leaf, container].find(el => selector === '#' + el.id),
  } })
  const page = Object.assign(new EventEmitter(), {
    url: () => url,
    viewportSize: () => viewport, setViewportSize: async v => { viewport = v }, isClosed: () => false,
    screenshot: async ({ clip }) => {
      if (clip) duringCrop?.()
      const png = Buffer.alloc(24)
      png.writeUInt32BE(clip?.width ?? viewport.width, 16)
      png.writeUInt32BE(clip?.height ?? viewport.height, 20)
      return png
    },
    mouse: {
      move: async () => {}, click: async () => pageInput.push('click'),
      down: async () => pageInput.push('down'), up: async () => pageInput.push('up'),
      wheel: async (_x, y) => { scroll += y; world.scrollY = scroll },
    },
    keyboard: { press: async () => pageInput.push('press'), insertText: async () => pageInput.push('text') },
  })
  page.mainFrame = () => page
  let screencast, publish = () => true
  const castSessions = []
  const cdp = Object.assign(new EventEmitter(), { send: async (method, params) => {
    if (method === 'Page.startScreencast' || method === 'Page.stopScreencast' || method === 'Page.screencastFrameAck') {
      if (!screencast) throw new Error('No screencast in this fixture')
      screencast.push([method, params])
      return {}
    }
    if (method === 'Emulation.setDeviceMetricsOverride') {
      metrics.push(params)
      world.devicePixelRatio = dpr = params.deviceScaleFactor || 1
      return {}
    }
    if (method === 'Emulation.clearDeviceMetricsOverride') { world.devicePixelRatio = dpr = 1; return {} }
    if (method === 'Emulation.setTouchEmulationEnabled') return {}
    if (method === 'Input.dispatchTouchEvent') { touchEvents.push(params); return {} }
    if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: scroll, scale: pageScale } }
    if (method === 'Page.captureScreenshot') {
      const { clip } = params
      displayClips.push(clip)
      await duringDisplay?.(clip, params)
      const png = Buffer.alloc(displayPngSize(clip, params))
      png.writeUInt32BE(Math.round(clip.width * clip.scale * dpr), 16)
      png.writeUInt32BE(Math.round(clip.height * clip.scale * dpr), 20)
      return { data: png.toString('base64') }
    }
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
    if (method === 'DOM.describeNode') return { node: { backendNodeId: 1 } }
    if (method === 'DOM.resolveNode') return { object: { objectId: 'main-node' } }
    if (method === 'Runtime.releaseObjectGroup') return {}
    if (method === 'Runtime.getProperties') {
      const value = (name, value) => ({ name, isOwn: true, value })
      const properties = {
        'main-node': [value('__reactFiber$fixture', { objectId: 'fiber' })],
        fiber: [value('tag', { type: 'number', value: 5 }), value('_debugSource', { objectId: 'source' })],
        source: [value('fileName', { type: 'string', value: '/src/Button.tsx' }), value('lineNumber', { type: 'number', value: 24 }), { name: 'columnNumber', isOwn: true, get: { type: 'function' } }],
      }
      return { result: properties[params.objectId] }
    }
    world.args = params.arguments[0].value
    const result = await runInContext(`(${params.functionDeclaration})(args)`, world)
    return { result: react && params.returnByValue === false && result ? { objectId: 'isolated-node' } : { value: result } }
  } })
  page.context = () => ({ newCDPSession: async () => {
    const session = Object.assign(new EventEmitter(), {
      send: cdp.send,
      detach: () => cdp.send('Page.stopScreencast'),
    })
    castSessions.push(session)
    return session
  } })
  const overlays = []
  const view = new PageContext(page, cdp, profile, (event, data) => {
    if (event === 'selection') events.push(JSON.parse(JSON.stringify(data)))
    if (event === 'annotations') overlays.push(JSON.parse(JSON.stringify(data)))
    if (event === 'frame') {
      if (!publish()) return false
      frames.push(data)
    }
    return true
  })
  t.after(async () => { view.dispose(); await rm(profile, { recursive: true, force: true }) })
  return {
    view, page, url, events, overlays, pageInput, leaf, frames, displayClips, metrics, touchEvents,
    visualScale: value => {
      pageScale = value
      world.visualViewport = { scale: value, offsetLeft: 0, offsetTop: 0 }
    },
    duringCrop: hook => { duringCrop = hook },
    duringDisplay: hook => { duringDisplay = hook },
    displayPngSize: sizeFor => { displayPngSize = sizeFor },
    screencast: () => {
      screencast = []
      return {
        commands: screencast,
        publish: predicate => { publish = predicate },
        emit: (sessionId, color, size = viewport, timestamp) => {
          const png = Buffer.alloc(25)
          png.writeUInt32BE(size.width, 16)
          png.writeUInt32BE(size.height, 20)
          png[24] = color
          castSessions[sessionId - 1].emit('Page.screencastFrame', {
            sessionId: 1, data: png.toString('base64'),
            metadata: { monotonicTimestamp: timestamp, deviceWidth: size.width, deviceHeight: size.height },
          })
        },
      }
    },
    replaceRoot: () => { world.document.documentElement = {} },
    replaceLeaf: () => { leaf.isConnected = false; leaf = element('em', 'leaf', container, 44, 80, 45, 24) },
  }
}

test('responsive device chrome, pointer and annotation crops use different scale domains', async t => {
  const { view, page, frames, displayClips, metrics, touchEvents, visualScale } = await fixture(t)
  const desktop = { width: 740, height: 600 }
  await view.resize(desktop.width, desktop.height, 1.25)
  visualScale(0.5)
  const device = { width: 380, height: 850 }
  await view.emulate({ enabled: true, ...device, scale: 0.5, dpr: 2, mobile: true, touch: true })
  await view.resize(730, 610, 1.25)
  assert.deepEqual(page.viewportSize(), device)
  assert.equal(metrics.at(-1).deviceScaleFactor, 2)
  assert.equal(metrics.at(-1).mobile, true)
  assert.equal(metrics.at(-1).screenOrientation, undefined)
  view.visibility(true)
  await wait(200)
  assert.deepEqual([frames[0].width, frames[0].height], [475, 1063])
  assert.deepEqual(frames[0].viewport, device)
  assert.equal(frames[0].visualScale, 0.5)
  await view.pointer({ kind: 'down', x: 44, y: 43, viewport: device })
  assert.deepEqual(touchEvents.at(-1).touchPoints, [{ x: 88, y: 86 }])
  view.visibility(false)
  assert.equal(touchEvents.at(-1).type, 'touchCancel')
  view.visibility(true)
  view.inspect(true)
  const selection = await view.pointer({ kind: 'click', x: 44, y: 43, viewport: device })
  assert.equal(selection.element.selector, '#leaf')
  assert.deepEqual({ ...selection.element.rect }, { x: 40, y: 40, width: 22.5, height: 12 })
  assert.deepEqual([selection.screenshot.width, selection.screenshot.height], [23, 12])
  assert.ok(displayClips.some(clip => clip.x === 80 && clip.y === 80 && clip.scale === 0.25))
  await view.emulate({ enabled: false })
  assert.deepEqual(page.viewportSize(), { width: 730, height: 610 })
  assert.equal(metrics.at(-1).deviceScaleFactor, 0)
  assert.equal(metrics.at(-1).mobile, false)
})

test('a page click waits until Chromium restores its temporary capture surface', async t => {
  const { view, pageInput, duringDisplay } = await fixture(t)
  let captureStarted, finishCapture
  const started = new Promise(resolve => { captureStarted = resolve })
  const release = new Promise(resolve => { finishCapture = resolve })
  duringDisplay(() => { captureStarted(); return release })
  await view.resize(480, 300, 2)
  view.visibility(true)
  await started
  const click = view.pointer({ kind: 'click', x: 100, y: 100 })
  try {
    await wait(0)
    assert.deepEqual(pageInput, [])
  } finally {
    finishCapture()
    await click
  }
  assert.deepEqual(pageInput, ['click'])
})

test('display scale is independent of CSS geometry and respects the frame dimension cap', async t => {
  const { view, page, frames, displayClips, metrics } = await fixture(t)
  const viewport = { width: 480, height: 300 }
  await view.resize(480, 300, 1.25)
  assert.equal(displayClips.length, 0)
  view.visibility(true)
  await eventually(() => frames.length > 0)
  assert.deepEqual([frames.at(-1).width, frames.at(-1).height, frames.at(-1).viewport], [600, 375, viewport])
  await view.resize(480, 300, 2)
  await eventually(() => frames.at(-1).width === 960)
  assert.deepEqual(page.viewportSize(), viewport)
  assert.deepEqual(metrics.map(m => [m.width, m.height, m.deviceScaleFactor]), [[480, 300, 0]])
  assert.deepEqual(displayClips.at(-1), { x: 0, y: 0, width: 480, height: 300, scale: 2 })
  await view.pointer({ kind: 'wheel', x: 50, y: 90, deltaY: 24 })
  await eventually(() => displayClips.at(-1).y === 24)
  view.inspect(true)
  const picked = await view.pointer({ kind: 'click', x: 50, y: 60, viewport })
  const pin = makePin(picked, picked.url, 'dpi-pick')
  assert.match(noteMessage([pin]), /bounds_css_px: top=56 left=40 width=45 height=24/)
  const evidence = await view.screenshot({ x: 0, y: 0, width: 35, height: 20 })
  assert.deepEqual([evidence.width, evidence.height], [35, 20])
  await view.resize(1600, 1000, 4)
  await eventually(() => frames.at(-1).width === 4096)
  assert.deepEqual([frames.at(-1).height, frames.at(-1).viewport], [2560, { width: 1600, height: 1000 }])
  assert.deepEqual(metrics.map(m => [m.width, m.height, m.deviceScaleFactor]), [[480, 300, 0], [1600, 1000, 0]])
})

test('a desktop display follows compositor damage and flushes the newest blocked frame', async t => {
  const { view, frames, screencast } = await fixture(t)
  const cast = screencast()
  view.visibility(true)
  const command = name => cast.commands.filter(([m]) => m === `Page.${name}`)
  await eventually(() => command('startScreencast').length === 1)
  assert.deepEqual(command('startScreencast')[0][1], { format: 'png', maxFramesInFlight: 1, sendLastFrame: true })
  const color = f => Buffer.from(f.png, 'base64')[24]
  cast.emit(1, 11, undefined, 1)
  await eventually(() => frames.length === 1)
  assert.equal(color(frames[0]), 11)
  await wait(300)
  assert.equal(frames.length, 1)

  cast.publish(() => false)
  cast.emit(1, 13, undefined, 3)
  cast.emit(1, 12, undefined, 2)
  assert.equal(frames.length, 1)
  cast.publish(() => true)
  await eventually(() => frames.length === 2)
  assert.equal(color(frames[1]), 13)
  assert.equal(command('screencastFrameAck').length, 3)

  cast.publish(() => false)
  cast.emit(1, 14)
  view.visibility(false)
  await eventually(() => command('stopScreencast').length === 1)
  cast.publish(() => true)
  cast.emit(1, 15)
  await wait(50)
  assert.equal(frames.length, 2)

  view.visibility(true)
  await eventually(() => command('startScreencast').length === 2)
  cast.emit(2, 16)
  await eventually(() => frames.length === 3)
  assert.equal(color(frames[2]), 16)
  await view.resize(500, 300, 1)
  await eventually(() => command('startScreencast').length === 3)
  cast.emit(2, 17) // Even a late, same-size frame from the previous CDP attachment is stale.
  cast.emit(3, 18)
  await eventually(() => frames.length === 4)
  assert.equal(color(frames[3]), 18)
  assert.deepEqual(frames[3].viewport, { width: 500, height: 300 })
})

test('a dense display refreshes on compositor damage without polling or reducing PNG quality', async t => {
  const { view, frames, screencast, displayClips, duringDisplay } = await fixture(t)
  const cast = screencast()
  const optimization = []
  duringDisplay((_clip, params) => {
    optimization.push(params.optimizeForSpeed)
    if (optimization.length === 1) cast.emit(1, 10, undefined, 2)
  })
  await view.resize(480, 300, 1.5)
  view.visibility(true)
  await eventually(() => cast.commands.some(([name]) => name === 'Page.startScreencast'))
  cast.emit(1, 11, undefined, 1)
  await eventually(() => frames.length === 1)
  assert.deepEqual([frames[0].width, frames[0].height], [720, 450])
  cast.emit(1, 11, undefined, 3)
  // The restoration frame arrived first. The older, temporary capture
  // surface must not trigger a new screenshot even if its PNG differs.
  cast.emit(1, 9, undefined, 2)
  await wait(200)
  assert.equal(displayClips.length, 1)

  cast.emit(1, 12, undefined, 4)
  await eventually(() => displayClips.length === 2)
  assert.deepEqual(optimization, [true, true])
  assert.equal(frames.length, 1) // The mocked sharp pixels are identical.
  const evidence = await view.screenshot()
  assert.deepEqual([evidence.width, evidence.height], [480, 300])
})

test('a temporary failure of the first sharp capture recovers on a still page', async t => {
  const { view, frames, screencast, displayClips, duringDisplay } = await fixture(t)
  const cast = screencast()
  duringDisplay(() => { if (displayClips.length === 1) throw new Error('compositor not ready') })
  await view.resize(480, 300, 1.5)
  view.visibility(true)
  await eventually(() => cast.commands.some(([name]) => name === 'Page.startScreencast'))
  cast.emit(1, 11, undefined, 1)
  await eventually(() => frames.length === 1)
  assert.equal(frames[0].width, 720)
  assert.equal(displayClips.length, 2)
})

test('queued input gets the raster before a dense refresh and still delivers its last paint', async t => {
  const { view, frames, screencast, displayClips } = await fixture(t)
  const cast = screencast()
  await view.resize(480, 300, 1.5)
  view.visibility(true)
  await eventually(() => cast.commands.some(([name]) => name === 'Page.startScreencast'))
  cast.emit(1, 11, undefined, 1)
  await eventually(() => frames.length === 1)

  const first = view.queueInput(), second = view.queueInput()
  cast.emit(1, 12, undefined, 2)
  await wait(65)
  assert.equal(displayClips.length, 1)
  first()
  second()
  await eventually(() => displayClips.length === 2)
})

test('a monitor change discards the in-flight raster and hidden resizes do not capture', async t => {
  const { view, frames, displayClips, duringDisplay } = await fixture(t)
  let release
  const pending = new Promise(resolve => { release = resolve })
  t.after(release)
  duringDisplay(clip => clip.scale === 1.25 ? pending : undefined)
  await view.resize(480, 300, 1.25)
  view.visibility(true)
  await eventually(() => displayClips.length === 1)
  await view.resize(480, 300, 2)
  release()
  await eventually(() => frames.length > 0)
  assert.deepEqual(frames.map(frame => frame.width), [960])
  view.visibility(false)
  const count = displayClips.length
  await view.resize(480, 300, 1.5)
  await wait(160)
  assert.equal(displayClips.length, count)
  view.visibility(true)
  await eventually(() => frames.at(-1).width === 720)
})

test('navigation waits for a temporary device raster and suspends capture until it commits', async t => {
  const { view, page, frames, displayClips, duringDisplay } = await fixture(t)
  const releaseCapture = Promise.withResolvers(), releaseNavigation = Promise.withResolvers()
  t.after(() => { releaseCapture.resolve(); releaseNavigation.resolve() })
  duringDisplay(() => displayClips.length === 1 ? releaseCapture.promise : undefined)
  await view.emulate(emulationSettings({ enabled: true, width: 390, height: 844, dpr: 2 }))
  view.visibility(true)
  await eventually(() => displayClips.length === 1)
  let navigating = false
  const navigation = view.navigate(async () => {
    navigating = true
    page.emit('framenavigated', page.mainFrame())
    await releaseNavigation.promise
  })
  await wait(25)
  assert.equal(navigating, false)
  releaseCapture.resolve()
  await eventually(() => navigating)
  await wait(160)
  assert.equal(displayClips.length, 1)
  assert.equal(frames.length, 0)
  releaseNavigation.resolve()
  await navigation
  await eventually(() => frames.length > 0)
})

test('an oversized display PNG backs off without changing the viewport or filling the wire', async t => {
  const { view, frames, displayClips, displayPngSize } = await fixture(t)
  displayPngSize(clip => clip.scale === 2 ? 7 * 1024 * 1024 : 24)
  await view.resize(480, 300, 2)
  view.visibility(true)
  await eventually(() => frames.length > 0)
  assert.equal(displayClips[0].scale, 2)
  assert.equal(displayClips[1].scale, 2) // Try stronger lossless compression before reducing resolution.
  assert.ok(displayClips[2].scale < 2)
  assert.ok(frames[0].width < 960)
  assert.deepEqual(frames[0].viewport, { width: 480, height: 300 })
  const evidence = await view.screenshot()
  assert.deepEqual([evidence.width, evidence.height], [480, 300])
})

test('stronger PNG compression can keep the full dense raster within the transport limit', async t => {
  const { view, frames, displayClips, displayPngSize } = await fixture(t)
  displayPngSize((_clip, params) => params.optimizeForSpeed ? 7 * 1024 * 1024 : 24)
  await view.resize(480, 300, 2)
  view.visibility(true)
  await eventually(() => frames.length > 0)
  assert.deepEqual(displayClips.map(clip => clip.scale), [2, 2])
  assert.equal(frames[0].width, 960)
})

async function eventually(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return
    await wait(10)
  }
  assert.fail('Expected a refreshed selection')
}

test('picker owns the gesture, label, and live rectangle until Escape clears the selection', async t => {
  const { view, events, pageInput, leaf } = await fixture(t)
  const pointer = (kind, fields = {}) => view.pointer({ kind, x: 50, y: 90, ...fields })
  const key = key => view.key({ kind: 'press', key })
  view.inspect(true)
  view.visibility(true)
  await pointer('move')
  assert.equal(events.at(-1).label, 'span#leaf')
  assert.deepEqual(events.at(-1).element.rect, { x: 40, y: 80, width: 45, height: 24 })
  await key('ArrowUp')
  assert.equal(events.at(-1).label, 'button#outer')
  await key('ArrowDown')
  assert.equal(events.at(-1).label, 'span#leaf')
  await pointer('down')
  await pointer('move', { x: 70 })
  await pointer('up', { x: 70 })
  assert.equal(events.some(e => e.kind === 'pick'), false)
  await pointer('down')
  const selected = await pointer('up')
  assert.equal(selected.label, 'span#leaf')
  assert.equal(selected.screenshot.width, 45)
  assert.equal((await view.pick(125, 90)).label, 'button#outer')
  assert.equal(events.at(-1).label, 'span#leaf')
  await pointer('leave')
  await pointer('click', { x: 140 })
  await key('Enter')
  await view.text('not typed')
  assert.equal(events.at(-1).kind, 'pick')
  assert.deepEqual(pageInput, [])
  await pointer('wheel', { deltaY: 24 })
  await eventually(() => events.at(-1).kind === 'anchor' && events.at(-1).element.rect.y === 56)
  await view.resize(380, 260)
  await eventually(() => events.at(-1).viewport.width === 380 && events.at(-1).element.rect.x === 80)
  leaf.isConnected = false
  await eventually(() => events.at(-1).kind === 'anchor' && events.at(-1).element === null)
  await key('Escape')
  assert.equal(events.at(-1).kind, 'clear')
  assert.equal(view.inspecting, true)
  await key('Escape')
  assert.equal(view.inspecting, false)
  await pointer('click')
  assert.deepEqual(pageInput, ['click'])
})

test('leave, navigation and visibility never revive geometry from an old page or gesture', async t => {
  const { view, page, events, pageInput } = await fixture(t)
  const pointer = kind => view.pointer({ kind, x: 50, y: 90 })
  view.inspect(true)
  view.visibility(true)
  await pointer('move')
  await pointer('down')
  await pointer('leave')
  assert.equal(events.at(-1).kind, 'leave')
  await pointer('up')
  assert.equal(events.some(e => e.kind === 'pick'), false)
  await view.key({ kind: 'down', key: 'Space' })
  await pointer('click')
  await view.key({ kind: 'up', key: 'Space' })
  assert.deepEqual(pageInput, ['click'])
  await pointer('click')
  assert.equal(events.at(-1).kind, 'pick')
  page.emit('framenavigated', page.mainFrame())
  assert.equal(events.at(-1).kind, 'clear')
  await pointer('click')
  view.visibility(false)
  view.visibility(true)
  await wait(160)
  assert.equal(events.at(-1).kind, 'clear')
})

test('Shift picks keep independent live targets and the UI can retain their numbered pins', async t => {
  const { view, url, overlays, pageInput, replaceRoot } = await fixture(t)
  view.inspect(true)
  view.visibility(true)
  const click = (x, modifiers = []) => view.pointer({ kind: 'click', x, y: 90, modifiers })
  const first = await click(50)
  const second = await click(125, ['shift'])
  assert.match(first.id, /^[-\w]+$/)
  assert.notEqual(second.id, first.id)
  assert.equal(second?.additive, true)
  assert.equal(second.element.selector, '#outer')
  assert.equal(first.additive, false)
  assert.deepEqual(Array.from(first.element.hierarchy, node => node.tag), ['body', 'button', 'span'])
  assert.equal(second.element.styles.display, 'block')
  assert.equal(second.element.framework, undefined)
  assert.ok(first.screenshot && second.screenshot)
  assert.deepEqual(pageInput, [])
  const selected = [first.element, second.element]
  const pins = selected.map(({ selector, rect }, i) => ({ id: `p${i}`, number: i + 1, selector, rect, kind: 'element' }))
  await view.annotations({ selected, pins, url })
  assert.deepEqual(overlays.at(-1).selected.map(item => item.selector), ['#leaf', '#outer'])
  const seen = overlays.length
  await view.annotations({ selected, pins, url })
  assert.equal(overlays.length, seen + 1)
  await view.pointer({ kind: 'wheel', x: 50, y: 90, deltaY: 24 })
  await eventually(() => overlays.at(-1).selected[0]?.rect.y === 56)
  assert.deepEqual(overlays.at(-1).pins.map(item => [item.id, item.number, item.rect.y]), [['p0', 1, 56], ['p1', 2, 36]])
  await view.resize(380, 260)
  await eventually(() => overlays.at(-1).pins[0]?.rect.x === 80)
  replaceRoot()
  await eventually(() => overlays.at(-1).pins.length === 0 && overlays.at(-1).selected.length === 0)
  await view.annotations({ selected, pins, url })
  assert.deepEqual(overlays.at(-1).pins, [])
})

test('managed selection replaces on plain click without retargeting an existing pin', async t => {
  const { view, url, overlays, replaceLeaf } = await fixture(t)
  view.inspect(true)
  view.visibility(true)
  const click = x => view.pointer({ kind: 'click', x, y: 90 })
  const first = await click(50)
  const pins = [{ ...first.element, id: 'original', number: 1, kind: 'element' }]
  await view.annotations({ url, pins, selected: [first.element] })
  const second = await click(125)
  assert.equal(second?.element?.selector, '#outer')
  await eventually(() => overlays.at(-1).selected[0]?.selector === '#outer')
  assert.equal(overlays.at(-1).selected.length, 1)
  replaceLeaf()
  await eventually(() => overlays.at(-1).pins.length === 0)
  assert.equal(overlays.at(-1).nextNumber, 2)
  const replacement = await click(50)
  assert.equal(replacement.element.tag, 'em')
  assert.notEqual(replacement.id, first.id)
  await view.annotations({ url, pins, selected: [replacement.element] })
  assert.deepEqual(overlays.at(-1).pins, [])
})

test('region pins track capture scroll and cannot be restored into a new document at the same URL', async t => {
  const { view, url, page, overlays } = await fixture(t)
  view.inspect(true)
  view.visibility(true)
  const rect = { x: 20, y: 50, width: 120, height: 70 }
  const pins = [{ id: 'crop', number: 1, kind: 'region', rect }]
  await view.screenshot(rect)
  await view.pointer({ kind: 'wheel', x: 50, y: 90, deltaY: 24 })
  await view.annotations({ url, pins, selected: [{ selector: '', rect }] })
  assert.equal(overlays.at(-1).pins[0].rect.y, 26)
  assert.equal(overlays.at(-1).selected[0].rect.y, 26)
  await view.annotations({ url: url + '/stale', pins: [], selected: [] })
  assert.equal(overlays.at(-1).pins[0].id, 'crop')
  page.emit('framenavigated', page.mainFrame())
  assert.deepEqual(overlays.at(-1).pins, [])
  await view.annotations({ url, pins, selected: [] })
  assert.deepEqual(overlays.at(-1).pins, [])
})

test('an Alt press survives release and the group screenshot crops live, viewport-clipped geometry', async t => {
  const { view, url, pageInput, replaceLeaf } = await fixture(t)
  view.inspect(true)
  view.visibility(true)
  const first = await view.pointer({ kind: 'click', x: 50, y: 90 })
  await view.pointer({ kind: 'down', x: 125, y: 90, modifiers: ['alt'] })
  const second = await view.pointer({ kind: 'up', x: 125, y: 90 })
  assert.deepEqual(second?.modifiers, { shift: false, alt: true })
  assert.equal(second.element.selector, '#outer')
  assert.deepEqual(pageInput, [])
  await view.pointer({ kind: 'wheel', x: 50, y: 90, deltaY: 70 })
  const selected = [first, second].map(({ id, element }) => ({ selector: element.selector, selectionId: id }))
  const screenshot = await view.screenshotSelection({ url, selected })
  assert.equal(screenshot.width, 180)
  assert.equal(screenshot.height, 54)
  replaceLeaf()
  await assert.rejects(view.screenshotSelection({ url, selected }), /no longer available/)
})

test('a pick carries ancestry, styles and explicit React source into a saved note message without reading accessors', async t => {
  const { view, leaf, url } = await fixture(t, true)
  leaf.parentElement.classList.push('toolbar')
  leaf.classList.push('label', 'md:block')
  view.inspect(true)
  const pick = await view.pointer({ kind: 'click', x: 50, y: 90 })
  assert.deepEqual(pick.element.framework, { name: 'React', source: { fileName: '/src/Button.tsx', lineNumber: 24 } })
  const pin = makePin(pick, url, 'pin1')
  const filed = withFilingScreenshot({ ...pin, note: 'Increase the hit area.', elements: [pin] }, pick.screenshot)
  const saved = JSON.parse(JSON.stringify(filed))
  assert.deepEqual(saved.elements[0].hierarchy.at(-1), { tag: 'span', id: 'leaf', classes: ['label', 'md:block'] })
  const message = noteMessage([saved])
  assert.ok(message.includes('```browser_element\nThe user selected this node in the browser preview.\n\ntag: span\ndom_path: button > span\n'))
  assert.ok(message.includes('DOM ancestry: body > button#outer.toolbar > span#leaf.label.md:block'))
  assert.ok(message.includes('Computed styles: display: block'))
  assert.ok(message.includes('Framework: React'))
  assert.ok(message.includes('Source: /src/Button.tsx:24'))
})

test('a document replaced during automatic capture never produces a pick for the old element', async t => {
  const { view, events, duringCrop, replaceRoot } = await fixture(t)
  view.inspect(true)
  duringCrop(replaceRoot)
  const pick = await view.pointer({ kind: 'click', x: 50, y: 90 })
  assert.equal(pick.element, null)
  assert.equal(events.some(event => event.kind === 'pick'), false)
})

test('a failed screenshot still reports the selected element once for its chip', async t => {
  const { view, events, duringCrop } = await fixture(t)
  view.inspect(true)
  duringCrop(() => { throw new Error('The screenshot timed out') })
  const pick = await view.pointer({ kind: 'click', x: 50, y: 90 })
  assert.equal(pick.element.selector, '#leaf')
  assert.equal(pick.screenshot, null)
  assert.deepEqual(events.filter(event => event.kind === 'pick').map(event => event.id), [pick.id])
})

test('dense display streams progressive CSS frames during interaction and refines after input settles', async t => {
  const { view, frames, screencast, displayClips } = await fixture(t)
  const cast = screencast()
  await view.resize(480, 300, 1.5)
  view.visibility(true)
  await eventually(() => cast.commands.some(([name]) => name === 'Page.startScreencast'))
  // Initial rest frame is sharp HiDPI.
  cast.emit(1, 11, undefined, 1)
  await eventually(() => frames.length === 1)
  assert.deepEqual([frames[0].width, frames[0].height], [720, 450])
  assert.equal(displayClips.length, 1)

  // During active input, compositor damage emits live CSS frames immediately
  // without stalling on Page.captureScreenshot.
  const release = view.queueInput()
  cast.emit(1, 12, undefined, 2)
  await eventually(() => frames.length === 2)
  assert.deepEqual([frames[1].width, frames[1].height], [480, 300])
  assert.equal(displayClips.length, 1)

  // Once input settles, a trailing HiDPI capture refines the surface.
  release()
  await eventually(() => displayClips.length === 2)
  await eventually(() => frames.length === 3)
  assert.deepEqual([frames[2].width, frames[2].height], [720, 450])
})

test('a pointer passing over the page or clicking it keeps a dense display sharp', async t => {
  const { view, frames, screencast, displayClips } = await fixture(t)
  const cast = screencast()
  await view.resize(480, 300, 1.5)
  view.visibility(true)
  await eventually(() => cast.commands.some(([name]) => name === 'Page.startScreencast'))
  cast.emit(1, 11, undefined, 1)
  await eventually(() => frames.length === 1)

  // A hover changes the page (a :hover style) but isn't scrolling or typing: it gets the HiDPI
  // capture, never the CSS-resolution preview that reads as blurry text.
  const release = view.queueInput('pointer', { kind: 'move', x: 50, y: 90 })
  cast.emit(1, 12, undefined, 2)
  await eventually(() => displayClips.length === 2)
  release()
  await wait(250)
  assert.deepEqual(frames.map(frame => [frame.width, frame.height]).filter(([width]) => width !== 720), [])

  // Nor is a click, tapped or held, left or right, even when the pointer wobbles while it's down:
  // Windows reports a move with the button held during most clicks.
  const down = view.queueInput('pointer', { kind: 'down', x: 50, y: 90, button: 'right' })
  const still = view.queueInput('pointer', { kind: 'move', x: 50, y: 90, button: 'right' })
  const wobble = view.queueInput('pointer', { kind: 'move', x: 50.8, y: 89.6, button: 'right' })
  cast.emit(1, 13, undefined, 3)
  await eventually(() => displayClips.length === 3)
  down()
  still()
  wobble()
  const up = view.queueInput('pointer', { kind: 'up', x: 50, y: 90, button: 'right' })
  cast.emit(1, 14, undefined, 4)
  await eventually(() => displayClips.length === 4)
  up()
  await wait(250)
  assert.deepEqual(frames.map(frame => [frame.width, frame.height]).filter(([width]) => width !== 720), [])

  // Chromium holds the button until it runs a queued release. A move queued in that moment is a
  // hover again, and so is every move after it.
  const click = view.queueInput('pointer', { kind: 'down', x: 50, y: 90 })
  await view.pointer({ kind: 'down', x: 50, y: 90 })
  click()
  const lift = view.queueInput('pointer', { kind: 'up', x: 50, y: 90 })
  const away = view.queueInput('pointer', { kind: 'move', x: 200, y: 200 })
  await view.pointer({ kind: 'up', x: 50, y: 90 })
  lift()
  away()
  const hover = view.queueInput('pointer', { kind: 'move', x: 220, y: 210 })
  cast.emit(1, 15, undefined, 5)
  await eventually(() => displayClips.length === 5)
  hover()
  await wait(250)
  assert.deepEqual(frames.map(frame => [frame.width, frame.height]).filter(([width]) => width !== 720), [])

  // A drag keeps changing the page while it lasts: it gets the quick frames, even before its
  // press has run.
  const press = view.queueInput('pointer', { kind: 'down', x: 50, y: 90 })
  const drag = view.queueInput('pointer', { kind: 'move', x: 80, y: 90 })
  cast.emit(1, 16, undefined, 6)
  await eventually(() => frames.some(frame => frame.width === 480))
  press()
  drag()
  await wait(250)

  // A drag released outside the page never sends its release: leaving the page ends it, so the
  // hover that follows is sharp again.
  view.queueInput('pointer', { kind: 'leave' })()
  const back = view.queueInput('pointer', { kind: 'move', x: 60, y: 90 })
  const seen = frames.length, clips = displayClips.length
  cast.emit(1, 17, undefined, 7)
  await eventually(() => displayClips.length > clips)
  back()
  await wait(250)
  assert.deepEqual(frames.slice(seen).map(frame => frame.width).filter(width => width !== 720), [])
})

test('redundant mouse moves at the same coordinates are skipped before clicks and wheels', async t => {
  const { view, page } = await fixture(t)
  const moves = []
  page.mouse.move = async (x, y) => { moves.push([x, y]) }
  await view.pointer({ kind: 'move', x: 50, y: 90 })
  await view.pointer({ kind: 'move', x: 50, y: 90 })
  await view.pointer({ kind: 'down', x: 50, y: 90 })
  await view.pointer({ kind: 'up', x: 50, y: 90 })
  await view.pointer({ kind: 'wheel', x: 50, y: 90, deltaX: 0, deltaY: 40 })
  assert.deepEqual(moves, [[50, 90]])
  await view.pointer({ kind: 'wheel', x: 60, y: 95, deltaX: 0, deltaY: 40 })
  assert.deepEqual(moves, [[50, 90], [60, 95]])
})

test('progressiveFirstFrame emits an immediate compositor frame before sharp HiDPI capture finishes', async t => {
  const { page, url } = await fixture(t)
  const profile = await mkdtemp(join(tmpdir(), 'kavex-prog-first-'))
  t.after(() => rm(profile, { recursive: true, force: true }))
  const frames = []
  let castSession, releaseSharp
  const sharpGate = new Promise(resolve => { releaseSharp = resolve })
  const cdp = Object.assign(new EventEmitter(), {
    send: async (method, params) => {
      if (method === 'Page.captureScreenshot') {
        await sharpGate
        const png = Buffer.alloc(24)
        png.writeUInt32BE(Math.round(params.clip.width * params.clip.scale), 16)
        png.writeUInt32BE(Math.round(params.clip.height * params.clip.scale), 20)
        return { data: png.toString('base64') }
      }
      if (method === 'Page.getLayoutMetrics') return { cssVisualViewport: { pageX: 0, pageY: 0, scale: 1 } }
      return {}
    },
  })
  page.context = () => ({
    newCDPSession: async () => {
      castSession = Object.assign(new EventEmitter(), { send: async () => ({}), detach: async () => {} })
      return castSession
    },
  })
  const dockView = new PageContext(page, cdp, profile, (event, data) => {
    if (event === 'frame') frames.push(data)
    return true
  }, 1.5, { progressiveFirstFrame: true })
  t.after(() => dockView.dispose())
  dockView.visibility(true)
  await eventually(() => Boolean(castSession))
  const png = Buffer.alloc(25)
  png.writeUInt32BE(480, 16)
  png.writeUInt32BE(300, 20)
  png[24] = 7
  castSession.emit('Page.screencastFrame', {
    sessionId: 1, data: png.toString('base64'),
    metadata: { deviceWidth: 480, deviceHeight: 300, timestamp: 1 },
  })
  await eventually(() => frames.length === 1)
  assert.deepEqual([frames[0].width, frames[0].height], [480, 300])
  releaseSharp()
  await eventually(() => frames.length === 2)
  assert.deepEqual([frames[1].width, frames[1].height], [720, 450])
  assert.equal(url.startsWith('http://'), true)
})

test('controller coalesces bursty moves, sums wheels, collapses resizes and annotations, and preserves boundaries', () => {
  const m = coalesceQueued({ method: 'pointer', params: { kind: 'move', x: 1, y: 2 } }, 'pointer', { kind: 'move', x: 9, y: 8 })
  assert.deepEqual(m?.merged, { kind: 'move', x: 9, y: 8 })
  assert.equal(coalesceQueued({ method: 'pointer', params: { kind: 'move', x: 1, y: 2 } }, 'pointer', { kind: 'down', x: 1, y: 2 }), null)
  assert.equal(coalesceQueued({ method: 'pointer', params: { kind: 'move', x: 1, y: 2, localOnly: true } }, 'pointer', { kind: 'move', x: 9, y: 8 }), null)
  const w = coalesceQueued(
    { method: 'devtoolsPointer', params: { kind: 'wheel', x: 10, y: 20, deltaX: 2, deltaY: 30 } },
    'devtoolsPointer',
    { kind: 'wheel', x: 15, y: 25, deltaX: 3, deltaY: 45 },
  )
  assert.deepEqual(w?.merged, { kind: 'wheel', x: 15, y: 25, deltaX: 5, deltaY: 75 })
  const r = coalesceQueued({ method: 'resize', params: { width: 500, height: 400, scale: 1 } }, 'resize', { width: 640, height: 480, scale: 1.5 })
  assert.deepEqual(r?.merged, { width: 640, height: 480, scale: 1.5 })
  assert.deepEqual(r?.supersededResult, { width: 500, height: 400 })
  const a = coalesceQueued({ method: 'annotations', params: { url: 'http://a/', pins: [] } }, 'annotations', { url: 'http://a/', pins: [{ id: 'p1' }] })
  assert.deepEqual(a?.merged, { url: 'http://a/', pins: [{ id: 'p1' }] })
})
