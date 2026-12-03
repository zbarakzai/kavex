import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createContext, runInContext } from 'node:vm'
import { PageContext } from './page-context.mjs'

async function fixture(t) {
  const profile = await mkdtemp(join(tmpdir(), 'kavex-picker-test-'))
  let viewport = { width: 480, height: 300 }
  let scroll = 0
  const events = [], pageInput = []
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
  const leaf = element('span', 'leaf', container, 40, 80, 45, 24)
  const world = createContext({ CSS: { escape: text => text }, getComputedStyle: () => ({ visibility: 'visible' }), document: {
    body,
    elementFromPoint: (x, y) => [leaf, container].find(el => {
      const r = el.getBoundingClientRect()
      return el.isConnected && x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height
    }) ?? body,
    querySelector: selector => [leaf, container].find(el => selector === '#' + el.id),
  } })
  const page = Object.assign(new EventEmitter(), {
    viewportSize: () => viewport, setViewportSize: async v => { viewport = v }, isClosed: () => false,
    screenshot: async ({ clip }) => {
      const png = Buffer.alloc(24)
      png.writeUInt32BE(clip?.width ?? viewport.width, 16)
      png.writeUInt32BE(clip?.height ?? viewport.height, 20)
      return png
    },
    mouse: {
      move: async () => {}, click: async () => pageInput.push('click'),
      down: async () => pageInput.push('down'), up: async () => pageInput.push('up'),
      wheel: async (_x, y) => { scroll += y },
    },
    keyboard: { press: async () => pageInput.push('press'), insertText: async () => pageInput.push('text') },
  })
  page.mainFrame = () => page
  const cdp = { send: async (method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 }
    world.args = params.arguments[0].value
    return { result: { value: await runInContext(`(${params.functionDeclaration})(args)`, world) } }
  } }
  const view = new PageContext(page, cdp, profile, (event, data) => {
    if (event === 'selection') events.push(JSON.parse(JSON.stringify(data)))
    return true
  })
  t.after(async () => { view.dispose(); await rm(profile, { recursive: true, force: true }) })
  return { view, page, events, pageInput, leaf }
}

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
  view.clearPick() // The controller's main-frame navigation handler.
  assert.equal(events.at(-1).kind, 'clear')
  await pointer('click')
  view.visibility(false)
  view.visibility(true)
  await wait(160)
  assert.equal(events.at(-1).kind, 'clear')
})
