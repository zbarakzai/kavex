import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const viewMax = { width: 1600, height: 1000 }
const frameInterval = 125
const inputModifiers = new Map([
  ['alt', 'Alt'], ['control', 'Control'], ['ctrl', 'Control'], ['meta', 'Meta'], ['shift', 'Shift'],
])
const specialKeys = new Map([
  ['backspace', 'Backspace'], ['delete', 'Delete'], ['del', 'Delete'], ['enter', 'Enter'], ['return', 'Enter'],
  ['escape', 'Escape'], ['esc', 'Escape'], ['tab', 'Tab'], ['space', 'Space'], [' ', 'Space'],
  ['home', 'Home'], ['end', 'End'], ['pageup', 'PageUp'], ['pagedown', 'PageDown'], ['insert', 'Insert'],
  ['left', 'ArrowLeft'], ['right', 'ArrowRight'], ['up', 'ArrowUp'], ['down', 'ArrowDown'],
  ['arrowleft', 'ArrowLeft'], ['arrowright', 'ArrowRight'], ['arrowup', 'ArrowUp'], ['arrowdown', 'ArrowDown'],
  ...inputModifiers,
])

function short(value, max) {
  return String(value ?? '').slice(0, max)
}

function record(records, value, max = 150) {
  if (records.length === max) records.shift()
  records.push(value)
  return value
}

// Evaluated inside Chromium as inert page-side code, never from caller-supplied input.
function readPage({ point, action, direction }) {
  function selectorFor(element) {
    if (element.id && document.querySelector('#' + CSS.escape(element.id)) === element) {
      return '#' + CSS.escape(element.id)
    }
    const segments = []
    for (let node = element; node && segments.length < 12; node = node.parentElement) {
      if (node.id && document.querySelector('#' + CSS.escape(node.id)) === node) {
        segments.unshift('#' + CSS.escape(node.id))
        break
      }
      const tag = CSS.escape(node.localName)
      const siblings = node.parentElement?.children ?? []
      let index = 0
      for (const sibling of siblings) {
        if (sibling.localName === node.localName) ++index
        if (sibling === node) break
      }
      segments.unshift(index === 0 ? tag : tag + ':nth-of-type(' + index + ')')
    }
    return segments.join(' > ').slice(0, 1024)
  }
  function describe(el) {
    const rect = el.getBoundingClientRect()
    const tag = el.localName
    const text = String(el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
    const privateValue = tag === 'input' && ['password', 'hidden', 'file'].includes(el.type)
    const attributes = Object.fromEntries(Array.from(el.attributes).filter(({ name }) =>
      name !== 'value' && !name.startsWith('on') && !name.startsWith('data-')
    ).slice(0, 24).map(({ name, value }) => [name.slice(0, 100), value.slice(0, 320)]))
    return {
      selector: selectorFor(el), tag, text, attributes,
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      ...(!privateValue && ['input', 'textarea', 'select'].includes(tag) ? { value: String(el.value).slice(0, 512) } : {}),
    }
  }
  if (action) {
    // References live only in this isolated world, and never retarget a
    // selection to a replacement node that happens to reuse its selector.
    const picker = globalThis.kavexPicker ??= { children: [] }
    const hit = () => point && document.elementFromPoint(point.x, point.y)
    const live = ref => { const node = ref?.deref(); return node?.isConnected ? node : null }
    const parent = el => el?.parentElement
    let el
    if (action === 'anchor') el = live(picker.selected)
    else if (action === 'walk') {
      el = live(picker.hovered) ?? hit()
      if (el && direction === 'up') {
        const next = parent(el)
        if (next && next !== document.body && next !== document.documentElement) {
          picker.children.push(new WeakRef(el))
          el = next
        }
      } else if (el && direction === 'down') {
        const child = live(picker.children.pop())
        if (parent(child) === el) el = child
      }
    } else if (action === 'current' || action === 'pick-current') el = live(picker.hovered) ?? hit()
    else { el = hit(); picker.children = [] }
    if (!el || action !== 'evidence' && (el === document.body || el === document.documentElement)) return null
    if (action === 'pick' || action === 'pick-current') picker.selected = new WeakRef(el)
    else if (action !== 'anchor' && action !== 'evidence') picker.hovered = new WeakRef(el)
    const rect = el.getBoundingClientRect()
    if (!rect.width || !rect.height || getComputedStyle(el).visibility !== 'visible') return null
    const ident = el.id ? '#' + CSS.escape(el.id) : [...el.classList].slice(0, 2).map(c => '.' + CSS.escape(c)).join('')
    return { element: describe(el), label: (el.localName + ident).slice(0, 80) }
  }
  const nodes = document.querySelectorAll('a[href],button,input:not([type=hidden]),textarea,select,[role],[contenteditable],h1,h2,h3,h4,iframe,summary')
  const elements = []
  for (const node of nodes) {
    const rect = node.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility === 'visible') {
      const item = describe(node)
      elements.push({ ref: 'e' + (elements.length + 1), ...item })
      if (elements.length === 180) break
    }
  }
  return { url: location.href, title: document.title, text: (document.body?.innerText ?? '').trim().slice(0, 16000), elements }
}

function dimensions(buffer) {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function coordinate(value, label) {
  if (!Number.isFinite(value)) throw new Error(`A finite ${label} is required.`)
  return value
}

export function viewportSize(width, height) {
  return {
    width: Math.max(1, Math.min(viewMax.width, Math.round(coordinate(width, 'viewport width')))),
    height: Math.max(1, Math.min(viewMax.height, Math.round(coordinate(height, 'viewport height')))),
  }
}

function originRect(rect, viewport) {
  if (!rect) return undefined
  const left = coordinate(rect.x, 'screenshot x')
  const top = coordinate(rect.y, 'screenshot y')
  const right = left + coordinate(rect.width, 'screenshot width')
  const bottom = top + coordinate(rect.height, 'screenshot height')
  const x = Math.max(0, Math.floor(left))
  const y = Math.max(0, Math.floor(top))
  const width = Math.min(viewport.width, Math.ceil(right)) - x
  const height = Math.min(viewport.height, Math.ceil(bottom)) - y
  if (width <= 0 || height <= 0) throw new Error('The screenshot rectangle is outside the page viewport.')
  return { x, y, width, height }
}

async function capture(page, rect) {
  const clip = originRect(rect, page.viewportSize())
  return page.screenshot({ type: 'png', scale: 'css', timeout: 2500, caret: 'initial', ...(clip ? { clip } : {}) })
}

export class PageContext {
  #page
  #cdp
  #world
  #out
  #evidence
  #visible = false
  #frameEpoch = 0
  #timer
  #lastFrame
  #hoverKey = ''
  #anchorKey = ''
  #point
  #walked = false
  #selected = false
  #inspectorEpoch = 0
  #space = false
  #pageButtons = new Set()
  #pressed = new Set()
  #console = []
  #network = []
  #requests = new WeakMap()
  #press
  #inspecting = false
  #inFlight = false
  #resizing = false

  constructor(page, cdp, profile, publish) {
    this.#page = page
    this.#cdp = cdp
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.#world = undefined
    })
    this.#out = publish
    this.#evidence = join(profile, 'evidence')
    page.on('console', message => {
      const { url, lineNumber, columnNumber } = message.location()
      const value = record(this.#console, {
        level: message.type(), text: short(message.text(), 2048), url: short(url, 2048),
        line: lineNumber, column: columnNumber, timestamp: Date.now(),
      })
      publish('console', value)
    })
    page.on('pageerror', error => {
      publish('console', record(this.#console, {
        level: 'error', text: short(error.message, 2048), url: short(page.url(), 2048),
        line: null, column: null, timestamp: Date.now(),
      }))
    })
    page.on('request', req => {
      this.#requests.set(req, {
        method: short(req.method(), 32), url: short(req.url(), 2048),
        resourceType: req.resourceType(), timestamp: Date.now(),
      })
    })
    page.on('response', res => {
      const data = this.#requests.get(res.request())
      if (data) data.status = res.status()
    })
    const finished = req => {
      const data = this.#requests.get(req)
      if (!data) return
      this.#requests.delete(req)
      const error = req.failure()?.errorText
      const value = record(this.#network, {
        ...data, duration: Date.now() - data.timestamp, ...(error ? { error: short(error, 512) } : {}),
      })
      publish('network', value)
    }
    page.on('requestfinished', finished)
    page.on('requestfailed', finished)
  }

  get inspecting() { return this.#inspecting }
  console() { return [...this.#console] }
  network() { return [...this.#network] }

  inspect(enabled) {
    if (this.#inspecting === enabled) return
    this.#inspecting = enabled
    this.clearPick()
  }

  clearPick() {
    this.#leave()
    this.#space = false
    this.#selected = false
    this.#anchorKey = ''
    this.#out('selection', { kind: 'clear' })
  }

  #leave(emit = false) {
    ++this.#inspectorEpoch
    this.#point = undefined
    this.#walked = false
    if (emit && this.#hoverKey) this.#out('selection', { kind: 'leave' })
    this.#hoverKey = ''
    this.#press = undefined
  }

  async resize(width, height) {
    const viewport = viewportSize(width, height)
    const previous = this.#page.viewportSize()
    if (previous?.width !== viewport.width || previous?.height !== viewport.height) {
      ++this.#frameEpoch
      ++this.#inspectorEpoch
      this.#lastFrame = undefined
      this.#resizing = true
      try { await this.#page.setViewportSize(viewport) }
      finally {
        this.#resizing = false
        this.#scheduleFrame(0)
      }
    }
    return viewport
  }

  visibility(visible) {
    if (this.#visible === visible) return
    this.#visible = visible
    if (!visible && this.#inspecting) this.clearPick()
    ++this.#frameEpoch
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#lastFrame = undefined
    if (visible) this.#scheduleFrame(0)
  }

  #scheduleFrame(wait) {
    if (!this.#visible || this.#timer || this.#inFlight || this.#resizing || this.#page.isClosed()) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.#frame()
    }, wait)
  }

  async #frame() {
    if (this.#resizing) return
    const epoch = this.#frameEpoch
    this.#inFlight = true
    try {
      const png = await capture(this.#page)
      if (!this.#visible || epoch !== this.#frameEpoch) return
      if (!this.#lastFrame?.equals(png) && this.#out('frame', { ...dimensions(png), png: png.toString('base64') })) this.#lastFrame = png
      if (this.#inspecting) {
        if (this.#selected) await this.#refreshAnchor()
        else if (this.#point && !this.#space) await this.#hover(this.#walked ? 'current' : 'hover')
      }
    } catch {
      // A closing, crashed or navigating page may not have a paintable frame yet.
    } finally {
      this.#inFlight = false
      this.#scheduleFrame(frameInterval)
    }
  }

  async screenshot(rect) {
    const png = await capture(this.#page, rect)
    await mkdir(this.#evidence, { recursive: true, mode: 0o700 })
    const path = join(this.#evidence, randomUUID() + '.png')
    await writeFile(path, png, { flag: 'wx', mode: 0o600 })
    return { path, ...dimensions(png), mimeType: 'image/png' }
  }

  async #pickerWorld() {
    const { frameTree } = await this.#cdp.send('Page.getFrameTree')
    return this.#cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'kavex-browser-picker',
    })
  }

  async #readPage(point, action, direction) {
    for (let attempt = 0; ; attempt++) {
      const world = this.#world ??= this.#pickerWorld()
      try {
        const { executionContextId } = await world
        const response = await this.#cdp.send('Runtime.callFunctionOn', {
          functionDeclaration: readPage.toString(),
          executionContextId,
          arguments: [{ value: { point, action, direction } }],
          returnByValue: true,
        })
        if (response.exceptionDetails) throw new Error('Could not read the browser document.')
        return response.result.value ?? null
      } catch (error) {
        if (this.#world === world) this.#world = undefined
        if (attempt !== 0 || !/Execution context|Cannot find context|Frame.*not found/i.test(error.message)) throw error
      }
    }
  }

  snapshot() { return this.#readPage(null) }

  async #hover(action, direction) {
    const epoch = this.#inspectorEpoch
    const target = await this.#readPage(this.#point, action, direction)
    if (epoch !== this.#inspectorEpoch || this.#selected || !this.#point) return
    const data = target && { ...target, viewport: this.#page.viewportSize() }
    const key = data ? JSON.stringify([data.label, data.element.selector, data.element.rect, data.viewport]) : ''
    if (key === this.#hoverKey) return
    this.#hoverKey = key
    this.#out('selection', data ? { kind: 'hover', ...data } : { kind: 'leave' })
  }

  async #refreshAnchor() {
    const epoch = this.#inspectorEpoch
    const target = await this.#readPage(null, 'anchor')
    if (epoch !== this.#inspectorEpoch || !this.#selected) return
    const data = { element: target?.element ?? null, label: target?.label, viewport: this.#page.viewportSize() }
    const key = JSON.stringify([data.label, data.element?.rect, data.viewport])
    if (key === this.#anchorKey) return
    this.#anchorKey = key
    this.#out('selection', { kind: 'anchor', ...data })
  }

  async pick(x, y, current = false) {
    const point = { x: coordinate(x, 'pointer x'), y: coordinate(y, 'pointer y') }
    const keepSelection = this.#selected
    const select = this.#inspecting && !keepSelection
    const epoch = ++this.#inspectorEpoch
    const target = await this.#readPage(point, !select ? 'evidence' : current ? 'pick-current' : 'pick')
    if (!target || epoch !== this.#inspectorEpoch) {
      if (!target && epoch === this.#inspectorEpoch && this.#inspecting && !this.#selected) this.#leave(true)
      return { kind: 'pick', element: null, screenshot: null }
    }
    const viewport = this.#page.viewportSize()
    const screenshot = await this.screenshot(target.element.rect).catch(() => null)
    if (epoch !== this.#inspectorEpoch) return { kind: 'pick', element: null, screenshot: null }
    const result = { kind: 'pick', ...target, viewport, screenshot }
    if (select) {
      this.#selected = true
      this.#anchorKey = JSON.stringify([target.label, target.element.rect, viewport])
      this.#leave()
    }
    if (!keepSelection) this.#out('selection', result)
    return result
  }

  async #modifiers(modifiers, action) {
    const temp = []
    try {
      for (const value of new Set(Array.isArray(modifiers) ? modifiers : [])) {
        const key = inputModifiers.get(String(value).toLowerCase())
        if (key && !this.#pressed.has(key)) { await this.#page.keyboard.down(key); temp.push(key) }
      }
      return await action()
    } finally {
      for (const key of temp.reverse()) await this.#page.keyboard.up(key).catch(() => {})
    }
  }

  async pointer({ kind, x, y, button = 'left', modifiers, deltaX = 0, deltaY = 0, viewport }) {
    coordinate(x, 'pointer x')
    coordinate(y, 'pointer y')
    if (!['move', 'down', 'up', 'click', 'wheel', 'leave', 'clear'].includes(kind)) throw new Error('Unknown pointer action.')
    if (!['left', 'middle', 'right'].includes(button)) throw new Error('Unknown pointer button.')
    if (kind === 'clear') { this.clearPick(); return null }
    if (kind === 'leave') { this.#leave(true); return null }
    if (this.#inspecting && !this.#space && kind !== 'wheel' && !(kind === 'up' && this.#pageButtons.has(button))) {
      if (this.#selected) return null
      const size = this.#page.viewportSize()
      // A resize may reach Chromium before the matching raster reaches GPUI.
      // Don't pick whatever happens to be under the old frame's coordinates.
      if (viewport && (viewport.width !== size.width || viewport.height !== size.height)) {
        this.#leave(true)
        return null
      }
      if (kind === 'move') {
        ++this.#inspectorEpoch
        if (this.#press && Math.hypot(x - this.#press.x, y - this.#press.y) > 5) this.#press = undefined
        this.#point = { x, y }
        this.#walked = false
        await this.#hover('hover')
      } else if (kind === 'down') {
        if (button === 'left') this.#press = { x, y }
      } else if (button === 'left' && (kind === 'click' || kind === 'up')) {
        const press = this.#press
        this.#press = undefined
        if (kind === 'click' || press && Math.hypot(x - press.x, y - press.y) <= 5) {
          return this.pick(x, y, this.#walked && this.#point?.x === x && this.#point?.y === y)
        }
      }
      return null
    }
    await this.#modifiers(modifiers, async () => {
      const mouse = this.#page.mouse
      if (kind === 'click') { await mouse.click(x, y, { button }); return }
      await mouse.move(x, y)
      if (kind === 'down') { await mouse.down({ button }); this.#pageButtons.add(button) }
      if (kind === 'up') { await mouse.up({ button }); this.#pageButtons.delete(button) }
      if (kind === 'wheel') await mouse.wheel(coordinate(deltaX, 'wheel x'), coordinate(deltaY, 'wheel y'))
    })
    return null
  }

  async key({ kind, key, text, modifiers }) {
    if (!['down', 'up', 'press'].includes(kind) || typeof key !== 'string' || !key) {
      throw new Error('A valid browser key action is required.')
    }
    const raw = key.toLowerCase()
    const name = specialKeys.get(raw) ?? (/^f\d{1,2}$/.test(raw) ? raw.toUpperCase() : key)
    if (this.#inspecting) {
      if (name === 'Escape' && kind !== 'up') {
        if (this.#selected) this.clearPick()
        else this.inspect(false)
      } else if (name === 'Space') {
        if (kind === 'down' && !this.#space) { this.#space = true; this.#leave(true) }
        if (kind === 'up') this.#space = false
      } else if (!this.#space && kind !== 'up' && !this.#selected && this.#point) {
        if (name === 'ArrowUp' || name === 'ArrowDown') {
          ++this.#inspectorEpoch
          this.#walked = true
          await this.#hover('walk', name === 'ArrowUp' ? 'up' : 'down')
        } else if (name === 'Enter') {
          return this.pick(this.#point.x, this.#point.y, this.#walked)
        }
      } else if (kind === 'up' && this.#pressed.delete(name)) {
        await this.#page.keyboard.up(name)
      }
      return null
    }
    const keyboard = this.#page.keyboard
    if (kind === 'up') {
      this.#pressed.delete(name)
      await keyboard.up(name)
    } else {
      await this.#modifiers(Array.isArray(modifiers) ? modifiers.filter(value => inputModifiers.get(String(value).toLowerCase()) !== name) : [], async () => {
        if (kind === 'press') {
          if (name.length > 1 && typeof text === 'string' && text && !specialKeys.has(raw)) await this.text(text)
          else await keyboard.press(name)
        } else if (!this.#pressed.has(name)) {
          await keyboard.down(name)
          this.#pressed.add(name)
        }
      })
    }
    return null
  }

  async text(text) {
    if (typeof text !== 'string' || text.length > 16_000) throw new Error('Browser text must be at most 16000 characters.')
    if (text && !this.#inspecting) await this.#page.keyboard.insertText(text)
    return null
  }

  dispose() {
    this.visibility(false)
  }
}
