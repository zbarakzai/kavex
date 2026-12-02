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
function readPage({ point }) {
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
  if (point) {
    const el = document.elementFromPoint(point.x, point.y)
    return el ? describe(el) : null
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
  #pressed = new Set()
  #console = []
  #network = []
  #requests = new WeakMap()
  #picking = false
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
    this.#inspecting = enabled
    if (!enabled) this.clearPick()
  }

  clearPick() {
    this.#hoverKey = ''
    this.#picking = false
    this.#out('selection', { kind: 'clear' })
  }

  async resize(width, height) {
    const viewport = viewportSize(width, height)
    const previous = this.#page.viewportSize()
    if (previous?.width !== viewport.width || previous?.height !== viewport.height) {
      ++this.#frameEpoch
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
      if (!this.#visible || epoch !== this.#frameEpoch || this.#lastFrame?.equals(png)) return
      if (this.#out('frame', { ...dimensions(png), png: png.toString('base64') })) this.#lastFrame = png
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

  async #readPage(point) {
    for (let attempt = 0; ; attempt++) {
      const world = this.#world ??= this.#pickerWorld()
      try {
        const { executionContextId } = await world
        const response = await this.#cdp.send('Runtime.callFunctionOn', {
          functionDeclaration: readPage.toString(),
          executionContextId,
          arguments: [{ value: { point } }],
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

  async #element(x, y) {
    return this.#readPage({ x, y })
  }

  async pick(x, y) {
    const element = await this.#element(coordinate(x, 'pointer x'), coordinate(y, 'pointer y'))
    if (!element) {
      this.clearPick()
      return { kind: 'pick', element: null, screenshot: null }
    }
    const screenshot = await this.screenshot(element.rect).catch(() => null)
    const result = { kind: 'pick', element, screenshot }
    this.#out('selection', result)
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

  async pointer({ kind, x, y, button = 'left', modifiers, deltaX = 0, deltaY = 0 }) {
    coordinate(x, 'pointer x')
    coordinate(y, 'pointer y')
    if (!['move', 'down', 'up', 'click', 'wheel', 'leave'].includes(kind)) throw new Error('Unknown pointer action.')
    if (!['left', 'middle', 'right'].includes(button)) throw new Error('Unknown pointer button.')
    if (kind === 'leave') { this.clearPick(); return null }
    // Inspection gestures do not activate the target page element.
    if (this.#inspecting && kind !== 'wheel') {
      if (kind === 'move') {
        const element = await this.#element(x, y).catch(() => null)
        const key = element ? JSON.stringify([element.selector, element.rect]) : ''
        if (key !== this.#hoverKey) {
          this.#hoverKey = key
          this.#out('selection', element ? { kind: 'hover', element } : { kind: 'clear' })
        }
      } else if (kind === 'down') {
        this.#picking = button === 'left'
      } else if (kind === 'click' && button === 'left' || kind === 'up' && this.#picking) {
        this.#picking = false
        return this.pick(x, y)
      }
      return null
    }
    await this.#modifiers(modifiers, async () => {
      const mouse = this.#page.mouse
      if (kind === 'click') { await mouse.click(x, y, { button }); return }
      await mouse.move(x, y)
      if (kind === 'down') await mouse.down({ button })
      if (kind === 'up') await mouse.up({ button })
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
    if (this.#inspecting && name === 'Escape' && kind !== 'up') {
      this.inspect(false)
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
    if (text) await this.#page.keyboard.insertText(text)
    return null
  }

  dispose() {
    this.visibility(false)
  }
}