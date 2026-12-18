import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { deviceUserAgent, userAgentProfile } from './device.mjs'

const binaryFrames = process.env.KAVEX_BINARY_FRAMES === '1'
const viewMax = { width: 1600, height: 1000 }
const maxFrameSide = 4096 // Same raster bound as src/browser.rs.
// Base64 expands by 4/3. Reserve room for the frame's JSON and session ID
// inside the 8 MiB line shared by main.mjs and the native bridge.
const maxFramePngBytes = (8 * 1024 * 1024 - 64 * 1024) / 4 * 3
const frameInterval = 125
const inspectPollInterval = 200
const emulatedActiveInterval = 33
const emulatedIdleInterval = 250
const streamRetryInterval = 16
const streamStartupTimeout = 1800
const streamMinInterval = 1000 / 60
const streamBytesPerMs = 32 * 1024 * 1024 / 1000
const denseVerificationInterval = 350
const denseInputFrameInterval = 180
const denseInteractiveWindow = 160
const denseSettleInterval = 90
// How far, in CSS px, a held pointer moves before it's a drag rather than a click (as in Kavex).
const dragSlop = 5
const maxAnnotations = 64
const styleFields = [
  'display', 'position', 'color', 'background-color', 'font-family', 'font-size',
  'font-weight', 'line-height', 'text-align', 'padding', 'margin', 'border-radius',
  'outline-color', 'outline-style', 'outline-width', 'outline-offset',
]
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
function readPage({ point, action, direction, entries, styleFields, documentEpoch, namespace, emulated }) {
  if (action === 'device-dpr') return devicePixelRatio
  if (action === 'device-outline') {
    // The sheet is real CSS (including in DevTools), but has no DOM node
    // that could appear in picks or intercept page input.
    let sheet = globalThis.kavexDeviceOutline
    if (entries === 'off') {
      if (sheet) document.adoptedStyleSheets = document.adoptedStyleSheets.filter(item => item !== sheet)
      delete globalThis.kavexDeviceOutline
    } else if (entries === 'on') {
      if (!sheet) {
        sheet = globalThis.kavexDeviceOutline = new CSSStyleSheet()
        sheet.replaceSync(':root, :root * { outline: 1px solid rgba(58, 150, 221, 0.72) !important; outline-offset: -1px !important; }')
      }
      if (!document.adoptedStyleSheets.includes(sheet)) document.adoptedStyleSheets.push(sheet)
      sheet.disabled = false
    } else if (sheet) {
      sheet.disabled = true
    }
    return true
  }
  const visual = emulated && visualViewport
  const scale = visual ? visual.scale : 1
  const offsetX = visual ? visual.offsetLeft : 0
  const offsetY = visual ? visual.offsetTop : 0
  const surfaceRect = rect => ({
    x: (rect.x - offsetX) * scale, y: (rect.y - offsetY) * scale,
    width: rect.width * scale, height: rect.height * scale,
  })
  function uniqueId(element) {
    if (!element.id || element.id.length > 128) return false
    return typeof document.getElementById === 'function'
      ? document.getElementById(element.id) === element
      : document.querySelector('#' + CSS.escape(element.id)) === element
  }
  function selectorFor(element) {
    if (uniqueId(element)) {
      return '#' + CSS.escape(element.id)
    }
    const segments = []
    for (let node = element; node && segments.length < 12; node = node.parentElement) {
      if (uniqueId(node)) {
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
  function identity(el) {
    return { tag: el.localName, ...(el.id ? { id: el.id.slice(0, 128) } : {}), classes: [...el.classList].slice(0, 5).map(c => c.slice(0, 80)) }
  }
  function rectOf(el) {
    return surfaceRect(el.getBoundingClientRect())
  }
  function describe(el, detailed = false, light = false) {
    const rect = rectOf(el)
    const tag = el.localName
    if (light) return { selector: selectorFor(el), tag, rect }
    const text = String(el.innerText ?? el.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 260)
    const privateValue = tag === 'input' && ['password', 'hidden', 'file'].includes(el.type)
    const attributes = Object.fromEntries(Array.from(el.attributes).filter(({ name }) =>
      name !== 'value' && !name.startsWith('on') && !name.startsWith('data-')
    ).slice(0, 24).map(({ name, value }) => [name.slice(0, 100), value.slice(0, 320)]))
    const result = {
      selector: selectorFor(el), tag, text, attributes, rect,
      ...(!privateValue && ['input', 'textarea', 'select'].includes(tag) ? { value: String(el.value).slice(0, 512) } : {}),
    }
    if (detailed) {
      const hierarchy = []
      let framework
      for (let node = el; node && hierarchy.length < 8; node = node.parentElement) {
        hierarchy.unshift(identity(node))
        // Only use framework-owned markers on the inspected ancestry.
        if (!framework && /^\d+\.\d+\.\d+/.test(node.getAttribute?.('ng-version') ?? '')) framework = { name: 'Angular' }
        if (!framework && node.hasAttribute?.('data-v-app')) framework = { name: 'Vue' }
      }
      const computed = getComputedStyle(el)
      result.hierarchy = hierarchy
      result.styles = Object.fromEntries(styleFields.map(field => [field, computed.getPropertyValue(field).slice(0, 180)]).filter(([, value]) => value))
      if (framework) result.framework = framework
    }
    return result
  }
  if (action) {
    // References live only in this isolated world, and never retarget a
    // selection to a replacement node that happens to reuse its selector.
    const createPicker = () => ({
      documentEpoch, root: document.documentElement, children: [], next: 0,
      identities: new WeakMap(), nodes: new Map(), selectors: new Map(), pinNodes: new Map(),
    })
    if (globalThis.kavexPicker?.documentEpoch !== documentEpoch) globalThis.kavexPicker = createPicker()
    const picker = globalThis.kavexPicker
    if (picker.root !== document.documentElement) {
      globalThis.kavexPicker = createPicker()
      return { documentChanged: true }
    }
    const hit = () => point && document.elementFromPoint(point.x / scale + offsetX, point.y / scale + offsetY)
    const live = ref => { const node = ref?.deref(); return node?.isConnected ? node : null }
    const reference = item => picker.nodes.get(item.selectionId ?? picker.selectors.get(item.selector))
    const paintable = el => {
      if (!el) return null
      const rect = rectOf(el)
      return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility === 'visible' ? rect : null
    }
    const scroll = () => ({ x: scrollX, y: scrollY })
    if (action === 'scroll') return { ...scroll(), scale, offsetX, offsetY }
    if (action === 'node') return live(reference(entries))
    if (action === 'live') return entries.every(item => paintable(live(reference(item))))
    if (action === 'geometry') {
      const offset = scroll()
      const position = ({ rect, origin }) => surfaceRect({
        x: rect.x / origin.scale + origin.offsetX + origin.x - offset.x,
        y: rect.y / origin.scale + origin.offsetY + origin.y - offset.y,
        width: rect.width / origin.scale, height: rect.height / origin.scale,
      })
      const last = entries.selected.at(-1)
      let anchorNode = null
      const selected = entries.selected.map(item => {
        if (item.origin) return { selector: '', kind: 'region', rect: position(item) }
        const node = live(reference(item))
        const rect = paintable(node)
        if (item === last && rect) anchorNode = { node, rect }
        return rect ? { selector: selectorFor(node), selectionId: picker.identities.get(node), rect } : null
      }).filter(Boolean)
      const pins = entries.pins.flatMap(pin => {
        const { rect, origin, ...display } = pin
        if (origin) return [{ ...display, rect: position({ rect, origin }) }]
        let bound = picker.pinNodes.get(pin.id)
        const key = pin.selectionId ?? pin.selector
        if (bound?.key !== key) {
          bound = { key, node: reference(pin) }
          picker.pinNodes.set(pin.id, bound)
          if (picker.pinNodes.size > 256) picker.pinNodes.delete(picker.pinNodes.keys().next().value)
        }
        const node = live(bound.node)
        const liveRect = paintable(node)
        return liveRect ? [{ ...display, selectionId: picker.identities.get(node), rect: liveRect }] : []
      })
      let anchor
      if (last) {
        if (last.origin) {
          anchor = { element: selected.findLast(item => item.kind === 'region') ?? null }
        } else if (anchorNode && anchorNode.node !== document.body && anchorNode.node !== document.documentElement) {
          const el = anchorNode.node
          const ident = el.id ? '#' + CSS.escape(el.id.slice(0, 80)) : [...el.classList].slice(0, 2).map(c => '.' + CSS.escape(c.slice(0, 80))).join('')
          const id = picker.identities.get(el)
          anchor = {
            element: { selector: selectorFor(el), tag: el.localName, rect: anchorNode.rect },
            label: (el.localName + ident).slice(0, 80),
            ...(id ? { id } : {}),
          }
        } else {
          anchor = { element: null }
        }
      }
      return { selected, pins, ...(anchor !== undefined ? { anchor } : {}) }
    }
    const parent = el => el?.parentElement
    let el
    if (action === 'anchor') el = live(reference(entries))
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
    else {
      el = hit()
      picker.children = []
      if (action === 'hover') picker.hovered = undefined
    }
    if (!el || action !== 'evidence' && (el === document.body || el === document.documentElement)) return null
    const rect = paintable(el)
    if (!rect) return null
    const picking = action === 'pick' || action === 'pick-current'
    if (!picking && action !== 'anchor' && action !== 'evidence') picker.hovered = new WeakRef(el)
    const light = !picking && action !== 'evidence'
    const element = describe(el, picking || action === 'evidence', light)
    let id = picker.identities.get(el)
    if (picking) {
      if (!id) {
        id = `${namespace}-${documentEpoch}-${++picker.next}`
        picker.identities.set(el, id)
      }
      picker.nodes.delete(id)
      picker.nodes.set(id, new WeakRef(el))
      if (picker.nodes.size > 256) picker.nodes.delete(picker.nodes.keys().next().value)
      // Keep the exact selector and the bounded display locator used by older
      // consumers. Neither lookup interprets the strings as CSS.
      for (const key of new Set([element.selector, element.selector.slice(0, 350).trim()])) {
        picker.selectors.delete(key)
        picker.selectors.set(key, id)
        if (picker.selectors.size > 512) picker.selectors.delete(picker.selectors.keys().next().value)
      }
    }
    const ident = el.id ? '#' + CSS.escape(el.id.slice(0, 80)) : [...el.classList].slice(0, 2).map(c => '.' + CSS.escape(c.slice(0, 80))).join('')
    return { element, label: (el.localName + ident).slice(0, 80), ...(id ? { id } : {}) }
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

const readPageInstallDecl = `function(a){return (globalThis.__kavexReadPage=${readPage.toString()})(a)}`
const readPageCallDecl = 'function(a){return globalThis.__kavexReadPage?globalThis.__kavexReadPage(a):{__reinstall:true}}'
const readPageNodeDecl = 'function(a){return globalThis.__kavexReadPage(a)}'

function dimensions(buffer) {
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) }
}

function dimensionsBase64(b64) {
  return dimensions(Buffer.from(b64.slice(0, 32), 'base64'))
}

function base64ByteLength(b64) {
  const len = b64.length
  if (len === 0) return 0
  const pad = b64.charCodeAt(len - 1) === 61 ? (b64.charCodeAt(len - 2) === 61 ? 2 : 1) : 0
  return (len * 3 >> 2) - pad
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

export function deviceScale(value) {
  return Number.isFinite(value) ? Math.max(0.5, Math.min(4, value)) : 1
}

export function emulationSettings(params) {
  if (params.enabled === false) return { enabled: false }
  if (params.enabled !== true) throw new Error('Responsive emulation requires an enabled flag.')
  const { width, height, dpr = 0, scale = 'fit' } = params
  const uaProfile = userAgentProfile(params.uaProfile ?? 'none')
  if (![width, height].every(side => Number.isInteger(side) && side >= 1 && side <= maxFrameSide)) {
    throw new Error('Responsive viewport dimensions must be whole CSS pixels between 1 and 4096.')
  }
  if (!(scale === 'fit' || Number.isFinite(scale) && scale >= 0.5 && scale <= 1.5) ||
      !(dpr === 0 || Number.isFinite(dpr) && dpr >= 0.5 && dpr <= 4)) {
    throw new Error('Invalid responsive preview scale or device pixel ratio.')
  }
  const flags = Object.fromEntries(['touch', 'mobile', 'xray', 'rulers'].map(key => {
    const value = params[key] ?? false
    if (typeof value !== 'boolean') throw new Error(`Responsive emulation requires a boolean ${key} setting.`)
    return [key, value]
  }))
  return { enabled: true, width, height, scale, dpr, uaProfile, ...flags }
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

function rectKey(rect) {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0) return null
  return JSON.stringify([rect.x, rect.y, rect.width, rect.height])
}

function elementReference(item) {
  const { selector, selectionId } = item ?? {}
  if (typeof selector !== 'string' || !selector.length || selector.length > 1024) return null
  return { selector, ...(typeof selectionId === 'string' && selectionId.length > 0 && selectionId.length <= 128 ? { selectionId } : {}) }
}

function selectionKey(item) {
  return item.selectionId ?? item.selector ?? rectKey(item.rect)
}

function pickModifiers(input) {
  const held = Array.isArray(input) ? input.map(value => inputModifiers.get(String(value).toLowerCase())) : []
  return { shift: held.includes('Shift'), alt: held.includes('Alt') }
}

async function capture(page, rect) {
  const clip = originRect(rect, page.viewportSize())
  return page.screenshot({ type: 'png', scale: 'css', timeout: 2500, caret: 'initial', ...(clip ? { clip } : {}) })
}

async function captureDisplayBase64(page, cdp, viewport, scale, launchScale = 1) {
  if (scale === 1) return (await capture(page)).toString('base64')
  // Match Playwright's viewport crop, but let Chromium render a denser
  // compositor surface for this capture only. Leave the page's DPR, media
  // queries, pointer coordinates and CSS evidence capture untouched.
  const { cssVisualViewport: visual } = await cdp.send('Page.getLayoutMetrics')
  const shot = optimizeForSpeed => cdp.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: false, optimizeForSpeed,
    clip: {
      x: visual.pageX, y: visual.pageY,
      width: viewport.width / visual.scale, height: viewport.height / visual.scale,
      scale: scale * visual.scale / launchScale,
    },
  })
  let { data } = await shot(true)
  // Prefer fast lossless compression for live updates, but keep the original
  // resolution if stronger compression can still fit the transport budget.
  if (data.length > maxFramePngBytes * 4 / 3) ({ data } = await shot(false))
  return data
}

async function captureDeviceBase64(cdp, clip, scale, dpr) {
  const { cssVisualViewport: visual } = await cdp.send('Page.getLayoutMetrics')
  const { data } = await cdp.send('Page.captureScreenshot', {
    format: 'png', fromSurface: true, captureBeyondViewport: false,
    clip: {
      x: visual.pageX + clip.x / visual.scale, y: visual.pageY + clip.y / visual.scale,
      width: clip.width / visual.scale, height: clip.height / visual.scale,
      scale: scale * visual.scale / dpr,
    },
  })
  return { pngBase64: data, visualScale: visual.scale }
}

export class PageContext {
  #page
  #cdp
  #world
  #worldReady = false
  #out
  #evidence
  #evidenceReady = false
  #inspectRefreshInFlight = false
  #inspectRefreshPending = false
  #visible = false
  #frameEpoch = 0
  #displayScale = 1
  #launchScale = 1
  #viewportDpr = 1
  #desktopViewport
  #emulation = { enabled: false }
  #colorScheme = null
  #displayMetrics
  #touchOverride = false
  #uaProfile = 'none'
  #nativeDpr
  #outlineUsed = false
  #rasterScaleLimit = Infinity
  #raster = Promise.resolve()
  #timer
  #lastFrame
  #lastVisualScale
  #hoverKey = ''
  #anchorKey = ''
  #annotationKey = ''
  #annotationRevision = 0
  #managedAnnotations = false
  #pins = []
  #draftNumber = 1
  #pinScopes = new Map()
  #regionEvidence = new Map()
  #regionPins = new Map()
  #point
  #walked = false
  #selected = []
  #inspectorEpoch = 0
  #documentEpoch = 0
  #selectionNamespace = randomUUID()
  #space = false
  #pageButtons = new Set()
  #mousePos = null
  #touching = false
  #pressed = new Set()
  #console = []
  #network = []
  #requests = new WeakMap()
  #press
  #inspecting = false
  #inFlight = false
  #resizing = false
  #navigating = false
  #stream
  #streamFallbackEpoch
  #queuedInputs = 0
  #lastInputAt = 0
  // Input that keeps changing the page while it lasts (scrolling, typing, dragging): only this
  // streams CSS-resolution previews on a dense display. They read as blurry text, so a click or a
  // pointer passing over the page waits a moment for the sharp capture instead.
  #queuedActiveInputs = 0
  #lastActiveInputAt = 0
  // Where the queued press went down, until its release is queued (Chromium may still hold the
  // button until it runs that release), and whether the pointer has since moved far enough to
  // drag. Moves queued before the press runs count; nothing outlasts the release.
  #pressAt = null
  #dragging = false
  #emulatedIdleCount = 0
  #progressiveFirstFrame = false

  constructor(page, cdp, profile, publish, scale = 1, { progressiveFirstFrame = false, launchScale = 1 } = {}) {
    this.#page = page
    this.#cdp = cdp
    this.#displayScale = deviceScale(scale)
    this.#launchScale = deviceScale(launchScale)
    this.#progressiveFirstFrame = Boolean(progressiveFirstFrame)
    this.#desktopViewport = page.viewportSize()
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) this.resetDocument()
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
  get displayScale() { return this.#displayScale }
  displayOptions() {
    return { viewport: this.#desktopViewport, scale: this.#displayScale, emulation: this.#emulation, colorScheme: this.#colorScheme }
  }

  // null leaves prefers-color-scheme to the system.
  async colorScheme(scheme) {
    this.#colorScheme = scheme
    await this.#page.emulateMedia({ colorScheme: scheme })
  }
  console() { return [...this.#console] }
  network() { return [...this.#network] }

  // `method` and `params`: the request, to tell active input from a click or a pointer passing over.
  queueInput(method, params) {
    const pointer = method === 'pointer' || method === 'devtoolsPointer'
    const kind = pointer ? params?.kind : undefined
    if (kind === 'down') {
      this.#pressAt = { x: params.x, y: params.y }
      this.#dragging = false
    } else if (kind === 'up' || kind === 'click' || kind === 'leave') {
      // A press released outside the page sends no release; leaving the page ends it instead.
      this.#pressAt = null
      this.#dragging = false
    } else if (kind === 'move' && this.#pressAt && !this.#dragging) {
      const from = this.#pressAt
      this.#dragging = !(Math.hypot(params.x - from.x, params.y - from.y) <= dragSlop)
    }
    const sharp = pointer && kind !== 'wheel' && !(kind === 'move' && this.#dragging)
    ++this.#queuedInputs
    this.#lastInputAt = performance.now()
    if (!sharp) {
      ++this.#queuedActiveInputs
      this.#lastActiveInputAt = this.#lastInputAt
    }
    if (this.#stream) {
      this.#stream.verified = false
      this.#stream.hadActivity = true
    }
    return () => {
      --this.#queuedInputs
      this.#lastInputAt = performance.now()
      if (!sharp) {
        --this.#queuedActiveInputs
        this.#lastActiveInputAt = this.#lastInputAt
      }
      if (this.#queuedInputs <= 1 && this.#stream?.dirty) {
        if (this.#stream.dense && this.#stream.hasSharp && this.#queuedInputs === 0 && (!sharp || this.#progressiveFirstFrame)) {
          this.#scheduleDenseRefine(this.#stream)
        } else {
          clearTimeout(this.#timer)
          this.#timer = undefined
          this.#scheduleFrame(0)
        }
      }
    }
  }

  inspect(enabled) {
    if (this.#inspecting === enabled) return
    this.#inspecting = enabled
    this.#clearAnnotations()
    if (enabled) this.#scheduleFrame(0)
  }

  clearPick() {
    this.#leave()
    this.#space = false
    this.#selected = []
    ++this.#annotationRevision
    this.#anchorKey = ''
    this.#out('selection', { kind: 'clear' })
    void this.#refreshGeometry().catch(() => {})
  }

  resetDocument() {
    ++this.#documentEpoch
    ++this.#frameEpoch
    this.#stopStream()
    this.#lastFrame = undefined
    this.#mousePos = null
    void this.#cancelTouch()
    this.#rasterScaleLimit = Infinity
    this.#world = undefined
    this.#worldReady = false
    // This also runs for hidden tabs that have no display capture loop.
    if (this.#outlineUsed) void this.#withRaster(() => this.#syncOutline()).catch(() => {})
    this.#regionEvidence.clear()
    this.#regionPins.clear()
    if (this.#inspecting) this.#clearAnnotations()
    this.#scheduleFrame(0)
  }

  #clearAnnotations() {
    this.#pins = []
    this.#draftNumber = 1
    this.clearPick()
  }

  #leave(emit = false) {
    ++this.#inspectorEpoch
    this.#point = undefined
    this.#walked = false
    if (emit && this.#hoverKey) this.#out('selection', { kind: 'leave' })
    this.#hoverKey = ''
    this.#press = undefined
  }

  // A CDP screenshot temporarily changes the renderer surface. Order capture,
  // viewport changes and physical input around that transient surface.
  #withRaster(operation) {
    const next = this.#raster.then(operation)
    this.#raster = next.catch(() => {})
    return next
  }

  async navigate(operation) {
    // A clipped CDP screenshot in flight across a navigation can never reply.
    // Retire its pixels, wait for it to restore the old surface, and do not
    // start a new capture until navigation has finished.
    this.#navigating = true
    ++this.#frameEpoch
    this.#stopStream()
    clearTimeout(this.#timer)
    this.#timer = undefined
    try { return await this.#withRaster(operation) }
    finally {
      this.#navigating = false
      this.#scheduleFrame(0)
    }
  }

  #syncOutline(mode = this.#emulation.xray ? 'on' : 'off') {
    if (mode === 'on') this.#outlineUsed = true
    return this.#readPage(null, 'device-outline', null, mode)
  }

  async #applyDisplayMetrics(viewport) {
    const { enabled, mobile = false, dpr = 0, touch = false, uaProfile = 'none' } = this.#emulation
    if (touch !== this.#touchOverride) {
      await this.#cdp.send('Emulation.setTouchEmulationEnabled', touch ? { enabled: true, maxTouchPoints: 5 } : { enabled: false })
      this.#touchOverride = touch
    }
    if (uaProfile !== this.#uaProfile) {
      await this.#cdp.send('Emulation.setUserAgentOverride', { userAgent: await deviceUserAgent(uaProfile, this.#cdp) })
      this.#uaProfile = uaProfile
    }
    if (!enabled && this.#displayScale === 1) {
      if (this.#displayMetrics !== undefined) {
        await this.#cdp.send('Emulation.clearDeviceMetricsOverride')
        this.#viewportDpr = this.#launchScale
      }
      this.#displayMetrics = undefined
      return
    }
    const metrics = {
      ...viewport, screenWidth: viewport.width, screenHeight: viewport.height,
      mobile, deviceScaleFactor: dpr, dontSetVisibleSize: true,
    }
    const key = JSON.stringify(metrics)
    if (this.#displayMetrics !== key) {
      // Chromium restores metrics on the CDP session that captures a clip.
      // Use the same device metrics so capture cannot replace the layout.
      await this.#cdp.send('Emulation.setDeviceMetricsOverride', metrics)
      this.#viewportDpr = dpr || this.#launchScale
      this.#displayMetrics = key
    }
  }

  async resize(width, height, scale = this.#displayScale) {
    const viewport = viewportSize(width, height)
    this.#desktopViewport = viewport
    await this.#resizeViewport(this.#emulation.enabled ? this.#page.viewportSize() : viewport, scale)
    return viewport
  }

  async emulate(settings) {
    const previous = this.#emulation
    if (!previous.enabled && !settings.enabled) return
    const changed = ['enabled', 'width', 'height', 'dpr', 'mobile', 'touch', 'uaProfile'].some(key => previous[key] !== settings[key])
    if (changed) await this.#cancelTouch()
    if (settings.enabled && this.#nativeDpr === undefined) this.#nativeDpr = await this.#readPage(null, 'device-dpr')
    this.#emulation = settings
    const viewport = settings.enabled ? { width: settings.width, height: settings.height } : this.#desktopViewport
    await this.#resizeViewport(viewport, this.#displayScale, changed, previous.xray !== settings.xray)
  }

  async #resizeViewport(viewport, scale, metricsChanged = false, overlayChanged = false) {
    const previous = this.#page.viewportSize()
    const layoutChanged = previous?.width !== viewport.width || previous?.height !== viewport.height
    scale = deviceScale(scale)
    const scaleChanged = scale !== this.#displayScale
    if (layoutChanged || metricsChanged || overlayChanged || scaleChanged) {
      this.#displayScale = scale
      this.#rasterScaleLimit = Infinity
      ++this.#frameEpoch
      this.#stopStream()
      this.#lastFrame = undefined
      this.#mousePos = null
      const clearDesktopMetrics = !this.#emulation.enabled && scale === 1 && this.#displayMetrics !== undefined
      if (layoutChanged || metricsChanged || overlayChanged || clearDesktopMetrics) {
        this.#leave(true)
        this.#resizing = true
        try {
          await this.#withRaster(async () => {
            if (layoutChanged) {
              await this.#page.setViewportSize(viewport)
              this.#viewportDpr = 1 // Playwright restores its context's device scale.
            }
            // Both sessions own a CDP metrics override. Reassert ours
            // after Playwright updates the backing viewport.
            if (layoutChanged && this.#displayMetrics !== undefined) this.#displayMetrics = ''
            await this.#applyDisplayMetrics(viewport)
            if (overlayChanged) await this.#syncOutline()
          })
        }
        finally {
          this.#resizing = false
          this.#scheduleFrame(0)
        }
      } else this.#scheduleFrame(0)
    }
  }

  visibility(visible) {
    if (this.#visible === visible) return
    this.#visible = visible
    if (!visible) { this.#mousePos = null; void this.#cancelTouch() }
    if (!visible && this.#inspecting) this.#clearAnnotations()
    ++this.#frameEpoch
    this.#stopStream()
    clearTimeout(this.#timer)
    this.#timer = undefined
    this.#lastFrame = undefined
    if (visible) this.#scheduleFrame(0)
  }

  #needsInspectPoll() {
    return this.#inspecting && Boolean(this.#selected.length || this.#pins.length || (this.#point && !this.#space))
  }

  #triggerInspectRefresh() {
    if (!this.#visible || !this.#needsInspectPoll()) return
    if (this.#inspectRefreshInFlight) {
      this.#inspectRefreshPending = true
      return
    }
    this.#inspectRefreshInFlight = true
    const run = async () => {
      try {
        do {
          this.#inspectRefreshPending = false
          await this.#refreshInFrame()
        } while (this.#inspectRefreshPending && this.#visible && this.#needsInspectPoll())
      } catch {}
      finally {
        this.#inspectRefreshInFlight = false
      }
    }
    void run()
  }

  #scheduleFrame(wait) {
    if (!this.#visible || this.#timer || this.#inFlight || this.#resizing || this.#navigating || this.#page.isClosed()) return
    if (this.#stream && (!this.#stream.dirty || this.#stream.refine) && !this.#needsInspectPoll()) return
    this.#timer = setTimeout(() => {
      this.#timer = undefined
      void this.#frame()
    }, Math.max(wait, this.#inputFrameDelay(this.#stream)))
  }

  #inputFrameDelay(stream) {
    // Let queued physical events through the raster lock first, but still
    // refresh periodically if a continuous burst never catches up.
    if (!stream?.dense || this.#queuedInputs < 2) return 0
    return Math.max(0, stream.captureAgain - performance.now())
  }

  #usesStream() {
    return !this.#emulation.enabled && this.#streamFallbackEpoch !== this.#frameEpoch
  }

  #stopStream() {
    const stream = this.#stream
    if (!stream) return
    this.#stream = undefined
    clearTimeout(stream.watchdog)
    clearTimeout(stream.retry)
    clearTimeout(stream.verify)
    clearTimeout(stream.refine)
    if (stream.cdp) void stream.cdp.detach().catch(() => {})
  }

  #scheduleDenseRefine(stream, wait = denseSettleInterval) {
    if (this.#stream !== stream || !stream.dense) return
    clearTimeout(stream.refine)
    stream.refine = setTimeout(() => {
      stream.refine = undefined
      if (this.#stream !== stream) return
      if (this.#queuedInputs > 0) {
        this.#scheduleDenseRefine(stream, wait)
        return
      }
      stream.dirty = true
      this.#scheduleFrame(0)
    }, wait)
  }

  #fallbackFromStream(stream) {
    if (this.#stream !== stream) return
    this.#streamFallbackEpoch = this.#frameEpoch
    this.#stopStream()
    this.#scheduleFrame(0)
  }

  async #startStream(epoch, viewport) {
    await this.#withRaster(async () => {
      if (!this.#visible || this.#frameEpoch !== epoch) return
      // When Chromium launched at this monitor's device scale factor, Page.startScreencast
      // renders native crisp HiDPI PNG frames directly at 60 FPS with zero blurry 1x fallback.
      const nativeMatch = Math.abs(this.#displayScale - this.#launchScale) < 0.01
      const dense = !nativeMatch
      const stream = {
        viewport, dense, nativeMatch, jpegPreview: false,
        verified: false,
        hadActivity: false,
        captureAgain: performance.now() + denseInputFrameInterval,
      }
      this.#stream = stream
      try {
        if (this.#stream !== stream) return
        // An encode in flight can outlive Page.stopScreencast. A separate
        // attachment for each stream keeps those frames off the next surface.
        const cdp = await this.#page.context().newCDPSession(this.#page)
        if (this.#stream !== stream) { await cdp.detach(); return }
        stream.cdp = cdp
        cdp.on('Page.screencastFrame', frame => this.#streamFrame(stream, frame))
        await cdp.send('Page.startScreencast', this.#launchScale === 1
          ? { format: 'png', maxFramesInFlight: 1, sendLastFrame: true }
          : { format: 'png', maxWidth: maxFrameSide, maxHeight: maxFrameSide, everyNthFrame: 1 })
      } catch {
        this.#fallbackFromStream(stream)
        return
      }
      if (this.#stream === stream && !stream.received) {
        stream.watchdog = setTimeout(() => this.#fallbackFromStream(stream), streamStartupTimeout)
      }
    })
  }

  #streamFrame(stream, { sessionId, data, metadata }) {
    if (this.#stream !== stream) return
    void stream.cdp.send('Page.screencastFrameAck', { sessionId }).catch(() => {})
    if (data.length < 32) return
    const viewport = stream.viewport
    // CDP already returns base64. Read just the PNG header for dimensions
    // instead of decoding and re-encoding the entire compositor image.
    const pixels = dimensionsBase64(data)
    if (stream.dense) {
      if (metadata?.deviceWidth !== viewport.width || metadata?.deviceHeight !== viewport.height) return
    } else if (this.#launchScale === 1) {
      if (pixels.width !== viewport.width || pixels.height !== viewport.height) return
    } else {
      const expectedW = Math.round(viewport.width * this.#launchScale)
      const expectedH = Math.round(viewport.height * this.#launchScale)
      if (metadata?.deviceWidth !== viewport.width || metadata?.deviceHeight !== viewport.height ||
          Math.abs(pixels.width - expectedW) > 2 || Math.abs(pixels.height - expectedH) > 2) {
        return
      }
    }
    // The transient clipped capture and the restored surface may finish
    // encoding in reverse order. Never replace newer compositor pixels.
    const timestamp = metadata?.monotonicTimestamp ?? metadata?.timestamp
    if (Number.isFinite(timestamp)) {
      if (timestamp < stream.timestamp) return
      stream.timestamp = timestamp
    }
    stream.received = true
    clearTimeout(stream.watchdog)
    if (stream.dense) {
      // Ignore damage during the temporary screenshot surface, including its
      // queued encodes.
      if (stream.capturing || metadata.timestamp <= stream.captureThrough) return
      if (stream.damage !== data) {
        stream.damage = data
        stream.dirty = true
        stream.verified = false
        stream.hadActivity = true
        // Only emit an immediate first-paint preview on the DevTools dock before
        // its initial sharp capture completes; never downgrade live page text to
        // blurry 1x previews during scrolling, typing, or dragging.
        if (this.#progressiveFirstFrame && !stream.hasSharp &&
            pixels.width === viewport.width && pixels.height === viewport.height &&
            data.length <= maxFramePngBytes * 4 / 3) {
          this.#queueStreamFrame(stream, { ...pixels, viewport, png: data })
          this.#scheduleDenseRefine(stream, 40)
          this.#triggerInspectRefresh()
        } else {
          this.#scheduleFrame(0)
        }
      }
      return
    }
    if (data.length > maxFramePngBytes * 4 / 3) {
      // The screenshot path may fit at full size with stronger compression.
      this.#fallbackFromStream(stream)
      return
    }
    this.#queueStreamFrame(stream, { ...pixels, viewport, png: data })
    this.#triggerInspectRefresh()
  }

  #queueStreamFrame(stream, frame) {
    // The native surface only displays the latest image. Keep the newest
    // unsent image on a busy pipe, even when Chromium never paints again.
    const key = frame.jpeg ?? frame.png
    stream.pending = key === stream.last ? undefined : frame
    if (!stream.retry) this.#publishStreamFrame(stream)
  }

  #publishStreamFrame(stream) {
    stream.retry = undefined
    const frame = stream.pending
    if (this.#stream !== stream || !frame) return
    const remaining = (stream.next ?? 0) - performance.now()
    if (remaining > 0) {
      stream.retry = setTimeout(() => this.#publishStreamFrame(stream), Math.ceil(remaining))
      return
    }
    if (!this.#out('frame', frame)) {
      stream.retry = setTimeout(() => this.#publishStreamFrame(stream), streamRetryInterval)
      return
    }
    stream.last = frame.jpeg ?? frame.png
    stream.pending = undefined
    stream.next = performance.now() + streamMinInterval
  }

  #verifyDenseFrame(stream, wait = denseVerificationInterval) {
    clearTimeout(stream.verify)
    if (stream.verified || !stream.hadActivity) return
    // Sub-CSS-pixel changes can survive only in the dense raster, so check
    // once after activity settles rather than polling forever while idle.
    stream.verify = setTimeout(() => {
      stream.verify = undefined
      if (this.#stream !== stream) return
      stream.verified = true
      stream.hadActivity = false
      stream.dirty = true
      this.#scheduleFrame(0)
    }, wait)
  }

  async #frame() {
    if (this.#resizing) return
    const epoch = this.#frameEpoch
    this.#inFlight = true
    let stream
    try {
      const viewport = this.#page.viewportSize()
      if (this.#usesStream() && !this.#stream) await this.#startStream(epoch, viewport)
      stream = this.#stream
      if (epoch !== this.#frameEpoch || stream && (!stream.dirty || stream.refine || this.#inputFrameDelay(stream) > 1)) {
        if (this.#visible && epoch === this.#frameEpoch) await this.#refreshInFrame()
        return
      }
      if (stream) stream.dirty = false
      const scale = Math.min(this.#displayScale, this.#rasterScaleLimit, maxFrameSide / Math.max(viewport.width, viewport.height))
      const current = () => this.#visible && epoch === this.#frameEpoch
      const image = await this.#withRaster(async () => {
        if (current() && this.#emulation.enabled) {
          return captureDeviceBase64(this.#cdp, { x: 0, y: 0, ...viewport }, scale, this.#emulation.dpr || this.#nativeDpr || 1)
        }
        if (current() && scale !== 1) await this.#applyDisplayMetrics(viewport)
        if (!current()) return null
        if (this.#inputFrameDelay(stream) > 1) { stream.dirty = true; return null }
        if (stream) stream.capturing = true
        try {
          return { pngBase64: await captureDisplayBase64(this.#page, this.#cdp, viewport, scale, this.#launchScale) }
        } finally {
          if (stream) {
            stream.capturing = false
            stream.captureThrough = Date.now() / 1000
            stream.captureAgain = performance.now() + denseInputFrameInterval
          }
        }
      })
      if (!image || !current()) return
      const { pngBase64, visualScale } = image
      const pngBytes = base64ByteLength(pngBase64)
      const pixels = dimensionsBase64(pngBase64)
      if (pngBytes > maxFramePngBytes || Math.max(pixels.width, pixels.height) > maxFrameSide) {
        // Busy photos/noise can exceed the pipe budget even at a legal size.
        // Back off for this document instead of silently dropping every frame.
        this.#rasterScaleLimit = Math.max(0.1, scale * Math.min(0.9, Math.sqrt(maxFramePngBytes / pngBytes) * 0.9))
        if (stream) stream.dirty = true
        return
      }
      if (stream) {
        const changed = stream.last !== pngBase64
        stream.hasSharp = true
        clearTimeout(stream.refine)
        stream.refine = undefined
        if (changed) {
          this.#queueStreamFrame(stream, { ...pixels, viewport, png: pngBase64 })
        }
        if (changed && !stream.verified) this.#verifyDenseFrame(stream)
      } else if ((this.#lastFrame !== pngBase64 || this.#lastVisualScale !== visualScale) && this.#out('frame', {
        ...pixels, viewport, ...(this.#emulation.enabled ? { emulated: true, visualScale } : {}),
        png: pngBase64,
      })) {
        this.#lastFrame = pngBase64
        this.#lastVisualScale = visualScale
        this.#emulatedIdleCount = 0
      } else if (this.#emulation.enabled) {
        this.#emulatedIdleCount++
      }
      await this.#refreshInFrame()
    } catch {
      // A closing, crashed or navigating page may not have a paintable frame yet.
      if (stream?.dense && this.#stream === stream) {
        stream.verified = false
        stream.hadActivity = true
        this.#verifyDenseFrame(stream, frameInterval)
      }
    } finally {
      this.#inFlight = false
      const nextWait = epoch !== this.#frameEpoch ? 0
        : this.#stream?.dirty && !this.#stream.refine ? streamMinInterval
          : this.#emulation.enabled
            ? ((performance.now() - this.#lastInputAt) < 250 || this.#emulatedIdleCount === 0
              ? emulatedActiveInterval
              : this.#emulatedIdleCount < 4 ? frameInterval : emulatedIdleInterval)
            : this.#stream ? inspectPollInterval : frameInterval
      this.#scheduleFrame(nextWait)
    }
  }

  async #refreshInFrame() {
    if (!this.#inspecting) return
    if (this.#selected.length || this.#pins.length) await this.#refreshGeometry()
    if (this.#point && !this.#space) await this.#hover(this.#walked ? 'current' : 'hover')
  }

  async screenshot(rect, rememberRegion = true) {
    const key = rememberRegion && this.#inspecting && this.#visible && rectKey(rect)
    const document = this.#documentEpoch
    const origin = key ? await this.#readPage(null, 'scroll').catch(() => null) : null
    const png = await this.#withRaster(async () => {
      if (!this.#emulation.enabled) return capture(this.#page, rect)
      const outline = this.#emulation.xray
      if (outline) await this.#syncOutline('suspend')
      try {
        const viewport = this.#page.viewportSize()
        const { pngBase64 } = await captureDeviceBase64(this.#cdp, originRect(rect, viewport) ?? { x: 0, y: 0, ...viewport },
          1, this.#emulation.dpr || this.#nativeDpr || 1)
        return Buffer.from(pngBase64, 'base64')
      } finally {
        if (outline && document === this.#documentEpoch) await this.#syncOutline()
      }
    })
    if (!this.#evidenceReady) {
      await mkdir(this.#evidence, { recursive: true, mode: 0o700 })
      this.#evidenceReady = true
    }
    const path = join(this.#evidence, randomUUID() + '.png')
    await writeFile(path, png, { flag: 'wx', mode: 0o600 })
    if (origin && document === this.#documentEpoch) {
      this.#regionEvidence.delete(key)
      this.#regionEvidence.set(key, origin)
      if (this.#regionEvidence.size > maxAnnotations) this.#regionEvidence.delete(this.#regionEvidence.keys().next().value)
    }
    return { path, ...dimensions(png), mimeType: 'image/png' }
  }

  async screenshotSelection({ url, selected }) {
    const unavailable = () => new Error('The selected elements are no longer available on this page.')
    if (!this.#visible || !this.#inspecting || url !== this.#page.url() ||
        !Array.isArray(selected) || !selected.length || selected.length > maxAnnotations) throw unavailable()
    const elements = selected.map(elementReference)
    if (elements.some(item => !item)) throw unavailable()
    const document = this.#documentEpoch
    const viewport = this.#page.viewportSize()
    const geometry = await this.#readPage(null, 'geometry', null, { pins: [], selected: elements })
    if (geometry?.selected.length !== elements.length) throw unavailable()
    let left = viewport.width, top = viewport.height, right = 0, bottom = 0
    for (const { rect } of geometry.selected) {
      // Elements can scroll away independently. Only visible portions should
      // expand the evidence, including the gaps between those portions.
      let clip
      try { clip = originRect(rect, viewport) } catch { continue }
      left = Math.min(left, clip.x)
      top = Math.min(top, clip.y)
      right = Math.max(right, clip.x + clip.width)
      bottom = Math.max(bottom, clip.y + clip.height)
    }
    if (right <= left || bottom <= top) throw new Error('The selected elements are outside the page viewport.')
    const image = await this.screenshot({ x: left, y: top, width: right - left, height: bottom - top }, false)
    if (document !== this.#documentEpoch || !this.#visible || !this.#inspecting ||
        !await this.#readPage(null, 'live', null, elements)) throw unavailable()
    return image
  }

  async #pickerWorld() {
    const { frameTree } = await this.#cdp.send('Page.getFrameTree')
    return this.#cdp.send('Page.createIsolatedWorld', {
      frameId: frameTree.frame.id,
      worldName: 'kavex-browser-picker',
    })
  }

  async #readPage(point, action, direction, entries, objectGroup) {
    const document = this.#documentEpoch
    for (let attempt = 0; ; attempt++) {
      const world = this.#world ??= this.#pickerWorld()
      const useCached = this.#worldReady
      try {
        const { executionContextId } = await world
        const functionDeclaration = useCached
          ? (objectGroup ? readPageNodeDecl : readPageCallDecl)
          : readPageInstallDecl
        const response = await this.#cdp.send('Runtime.callFunctionOn', {
          functionDeclaration,
          executionContextId,
          arguments: [{ value: { point, action, direction, entries, styleFields, documentEpoch: document,
            namespace: this.#selectionNamespace, emulated: this.#emulation.enabled } }],
          ...(objectGroup ? { objectGroup, returnByValue: false } : { returnByValue: true }),
        })
        if (response.exceptionDetails) {
          if (useCached) {
            this.#worldReady = false
            continue
          }
          throw new Error('Could not read the browser document.')
        }
        this.#worldReady = true
        if (document !== this.#documentEpoch) return null
        if (objectGroup) return response.result
        const result = response.result.value ?? null
        if (result?.__reinstall) {
          this.#worldReady = false
          continue
        }
        if (result?.documentChanged) {
          this.resetDocument()
          return null
        }
        return result
      } catch (error) {
        if (this.#world === world) {
          this.#world = undefined
          this.#worldReady = false
        }
        if (document !== this.#documentEpoch) return null
        if (attempt !== 0 || !/Execution context|Cannot find context|Frame.*not found/i.test(error.message)) throw error
      }
    }
  }

  async #framework(target) {
    if (target.element.framework || !target.id) return target.element.framework
    const objectGroup = `kavex-picker-${target.id}`
    const properties = async objectId => {
      const response = await this.#cdp.send('Runtime.getProperties', { objectId, ownProperties: true, generatePreview: false })
      return new Map(response.result.filter(entry => entry.value).map(({ name, value }) => [name, value]))
    }
    try {
      const isolated = await this.#readPage(null, 'node', null, { selectionId: target.id }, objectGroup)
      if (!isolated?.objectId) return undefined
      const { node } = await this.#cdp.send('DOM.describeNode', { objectId: isolated.objectId })
      const { object } = await this.#cdp.send('DOM.resolveNode', { backendNodeId: node.backendNodeId, objectGroup })
      // Read DevTools property descriptors in the page world. Do not call
      // page functions, invoke getters, or evaluate arbitrary expressions.
      const inspected = await properties(object.objectId)
      const fiberId = [...inspected].find(([name, value]) => name.startsWith('__reactFiber$') && value.objectId)?.[1].objectId
      if (!fiberId) return undefined
      const fiber = await properties(fiberId)
      if (fiber.get('tag')?.type !== 'number') return undefined
      const framework = { name: 'React' }
      const sourceId = fiber.get('_debugSource')?.objectId
      if (sourceId) {
        const source = await properties(sourceId)
        const fileName = source.get('fileName')?.value
        const lineNumber = source.get('lineNumber')?.value
        const columnNumber = source.get('columnNumber')?.value
        if (typeof fileName === 'string' && fileName.trim()) {
          framework.source = { fileName: fileName.slice(0, 320) }
          if (Number.isSafeInteger(lineNumber) && lineNumber > 0) framework.source.lineNumber = lineNumber
          if (Number.isSafeInteger(columnNumber) && columnNumber > 0) framework.source.columnNumber = columnNumber
        }
      }
      return framework
    } catch {
      // Production builds and documents without framework debug data are normal.
      return undefined
    } finally {
      void this.#cdp.send('Runtime.releaseObjectGroup', { objectGroup }).catch(() => {})
    }
  }

  snapshot() { return this.#readPage(null) }

  async #hover(action, direction) {
    if (!this.#point || this.#selected.length && !this.#managedAnnotations && !this.#point.additive) return
    const epoch = this.#inspectorEpoch
    const target = await this.#readPage(this.#point, action, direction)
    if (epoch !== this.#inspectorEpoch || !this.#point) return
    const data = target && { ...target, viewport: this.#page.viewportSize(), additive: this.#point.additive }
    const key = data ? JSON.stringify([data.label, data.element.selector, data.element.rect, data.viewport]) : ''
    if (key === this.#hoverKey) return
    this.#hoverKey = key
    this.#out('selection', data ? { kind: 'hover', ...data } : { kind: 'leave' })
  }

  async annotations({ pins, selected, url }) {
    if (!this.#visible || !this.#inspecting || url !== this.#page.url()) return null
    this.#managedAnnotations = true
    const elements = Array.isArray(selected) ? selected.slice(0, maxAnnotations) : []
    this.#selected = [...new Map(elements.flatMap(item => {
      const target = elementReference(item) ?? (!item?.selector && this.#regionReference(item?.rect))
      return target ? [[selectionKey(target), target]] : []
    })).values()]
    const ids = new Set()
    const updates = Array.isArray(pins) ? pins.slice(0, maxAnnotations) : []
    this.#draftNumber = 1
    for (const pin of updates) {
      if (Number.isSafeInteger(pin?.number) && pin.number >= this.#draftNumber && pin.number < Number.MAX_SAFE_INTEGER) {
        this.#draftNumber = pin.number + 1
      }
    }
    this.#pins = updates.flatMap(pin => {
      const { id, number, kind, rect } = pin ?? {}
      if (typeof id !== 'string' || !id.length || id.length > 128 || ids.has(id) || !Number.isSafeInteger(number) || number < 1) return []
      const scope = this.#pinScopes.get(id)
      if (scope !== undefined && scope !== this.#documentEpoch) return []
      if (scope === undefined) {
        this.#pinScopes.set(id, this.#documentEpoch)
        if (this.#pinScopes.size > 512) this.#pinScopes.delete(this.#pinScopes.keys().next().value)
      }
      const target = kind === 'element' ? elementReference(pin) : kind === 'region' ? this.#regionReference(rect, id) : null
      if (!target) return []
      ids.add(id)
      return [{ id, number, kind, ...target }]
    })
    ++this.#annotationRevision
    this.#anchorKey = ''
    await this.#refreshGeometry(true)
    if (this.#needsInspectPoll()) this.#scheduleFrame(inspectPollInterval)
    return null
  }

  #regionReference(rect, id) {
    const key = rectKey(rect)
    const saved = this.#regionPins.get(id)
    const origin = key && (saved?.key === key ? saved.origin : this.#regionEvidence.get(key))
    if (!origin) return null
    if (id) {
      this.#regionPins.set(id, { key, origin })
      if (this.#regionPins.size > maxAnnotations * 2) this.#regionPins.delete(this.#regionPins.keys().next().value)
    }
    return { origin, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
  }

  async #refreshGeometry(force = false) {
    const revision = this.#annotationRevision
    const epoch = this.#inspectorEpoch
    const document = this.#documentEpoch
    const viewport = this.#page.viewportSize()
    const entries = { selected: this.#selected, pins: this.#pins }
    const active = this.#visible && this.#inspecting && (entries.selected.length || entries.pins.length)
    const geometry = active ? await this.#readPage(null, 'geometry', null, entries) : { selected: [], pins: [] }
    if (!geometry || revision !== this.#annotationRevision || document !== this.#documentEpoch ||
        viewport.width !== this.#page.viewportSize().width || viewport.height !== this.#page.viewportSize().height) return
    const url = this.#page.url()
    const { selected, pins, anchor } = geometry
    const data = { selected, pins, url, viewport, nextNumber: this.#draftNumber }
    const key = JSON.stringify(data)
    if (force || (key !== this.#annotationKey && (active || this.#annotationKey))) {
      this.#annotationKey = active ? key : ''
      this.#out('annotations', data)
    }
    const last = entries.selected.at(-1)
    if (active && last && epoch === this.#inspectorEpoch && revision === this.#annotationRevision) {
      const target = anchor ?? (last.origin ? { element: selected.findLast(item => item.kind === 'region') } : null)
      const anchorData = { element: target?.element ?? null, label: target?.label, id: target?.id, viewport }
      const anchorKey = JSON.stringify([anchorData.label, anchorData.element?.rect, anchorData.viewport])
      if (anchorKey !== this.#anchorKey) {
        this.#anchorKey = anchorKey
        this.#out('selection', { kind: 'anchor', ...anchorData })
      }
    }
  }

  async pick(x, y, current = false, gesture = null) {
    const point = { x: coordinate(x, 'pointer x'), y: coordinate(y, 'pointer y') }
    const modifiers = gesture ?? pickModifiers()
    const additive = modifiers.shift || modifiers.alt
    const keepSelection = this.#selected.length > 0 && !additive && !(gesture && this.#managedAnnotations)
    const select = this.#inspecting && !keepSelection
    const epoch = ++this.#inspectorEpoch
    const target = await this.#readPage(point, !select ? 'evidence' : current ? 'pick-current' : 'pick')
    if (!target || epoch !== this.#inspectorEpoch) {
      if (!target && epoch === this.#inspectorEpoch && this.#inspecting && !this.#selected.length) this.#leave(true)
      return { kind: 'pick', element: null, screenshot: null }
    }
    const viewport = this.#page.viewportSize()
    const [screenshot, framework] = await Promise.all([
      this.screenshot(target.element.rect, false).catch(() => null),
      this.#framework(target),
    ])
    const item = { selector: target.element.selector, selectionId: target.id }
    if (select && epoch === this.#inspectorEpoch && !await this.#readPage(null, 'live', null, [item])) {
      return { kind: 'pick', element: null, screenshot: null }
    }
    if (epoch !== this.#inspectorEpoch) return { kind: 'pick', element: null, screenshot: null }
    if (framework) target.element.framework = framework
    const result = { kind: 'pick', ...target, viewport, screenshot, additive, modifiers, url: this.#page.url() }
    if (select) {
      this.#selected = additive
        ? [...this.#selected.filter(old => old.selector !== item.selector || old.selectionId && old.selectionId !== item.selectionId), item].slice(-maxAnnotations)
        : [item]
      ++this.#annotationRevision
      this.#anchorKey = JSON.stringify([target.label, target.element.rect, viewport])
      this.#leave()
      if (this.#needsInspectPoll()) this.#scheduleFrame(inspectPollInterval)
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

  async #cancelTouch() {
    if (!this.#touching) return
    this.#touching = false
    await this.#cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }).catch(() => {})
  }

  #modifierMask(modifiers) {
    const held = new Set(this.#pressed)
    for (const value of Array.isArray(modifiers) ? modifiers : []) {
      const key = inputModifiers.get(String(value).toLowerCase())
      if (key) held.add(key)
    }
    return (held.has('Alt') ? 1 : 0) | (held.has('Control') ? 2 : 0) |
      (held.has('Meta') ? 4 : 0) | (held.has('Shift') ? 8 : 0)
  }

  async #touch(kind, x, y, modifiers) {
    const mask = this.#modifierMask(modifiers)
    const send = (type, touchPoints) => this.#cdp.send('Input.dispatchTouchEvent', { type, touchPoints, modifiers: mask })
    if (kind === 'click' || kind === 'down') {
      await this.#cancelTouch()
      this.#touching = true
      try { await send('touchStart', [{ x, y }]) }
      catch (error) { this.#touching = false; throw error }
    }
    if (kind === 'move' && this.#touching) await send('touchMove', [{ x, y }])
    if ((kind === 'up' || kind === 'click') && this.#touching) {
      this.#touching = false
      await send('touchEnd', [])
    }
    return null
  }

  async pointer({ kind, x, y, button = 'left', count, modifiers, deltaX = 0, deltaY = 0, viewport }) {
    coordinate(x, 'pointer x')
    coordinate(y, 'pointer y')
    if (!['move', 'down', 'up', 'click', 'wheel', 'leave', 'clear'].includes(kind)) throw new Error('Unknown pointer action.')
    if (!['left', 'middle', 'right'].includes(button)) throw new Error('Unknown pointer button.')
    if (kind === 'wheel') { coordinate(deltaX, 'wheel x'); coordinate(deltaY, 'wheel y') }
    if (kind === 'clear') { this.clearPick(); return null }
    if (kind === 'leave') {
      this.#leave(true)
      // Clearing the picker alone leaves Chromium's :hover and canvas pointer
      // listeners on the last row. Keep menus frozen while picking, though.
      if (this.#mousePos && (!this.#inspecting || this.#space)) {
        await this.#withRaster(() => this.#page.mouse.move(-1, -1))
        this.#mousePos = null
      }
      return null
    }
    const size = this.#page.viewportSize()
    // Reject input through a stale raster while Chromium is resizing.
    if (viewport && (viewport.width !== size.width || viewport.height !== size.height)) {
      this.#leave(true)
      if (kind === 'up') {
        if (button === 'left') await this.#cancelTouch()
        if (this.#pageButtons.delete(button)) await this.#page.mouse.up({ button })
      }
      return null
    }
    if (this.#inspecting && !this.#space && kind !== 'wheel' && !(kind === 'up' &&
        (this.#pageButtons.has(button) || button === 'left' && this.#touching))) {
      const keys = pickModifiers(modifiers)
      const additive = keys.shift || keys.alt
      const pressed = this.#press?.modifiers
      if (this.#selected.length && !this.#managedAnnotations && !additive && !(pressed?.shift || pressed?.alt)) {
        this.#leave(true)
        return null
      }
      if (kind === 'move') {
        if (this.#press && Math.hypot(x - this.#press.x, y - this.#press.y) <= 5) return null
        ++this.#inspectorEpoch
        this.#press = undefined
        this.#point = { x, y, additive }
        this.#walked = false
        await this.#hover('hover')
        if (this.#needsInspectPoll()) this.#scheduleFrame(inspectPollInterval)
      } else if (kind === 'down') {
        if (button === 'left') this.#press = { x, y, modifiers: keys }
      } else if (button === 'left' && (kind === 'click' || kind === 'up')) {
        const press = kind === 'click' ? { x, y, modifiers: keys } : this.#press
        this.#press = undefined
        if (press && Math.hypot(x - press.x, y - press.y) <= 5) {
          const current = this.#walked && this.#point?.x === press.x && this.#point?.y === press.y
          return this.pick(press.x, press.y, current, press.modifiers)
        }
      }
      return null
    }
    if (this.#stream?.capturing) this.#stream.dirty = true
    if (this.#stream) {
      this.#stream.verified = false
      this.#stream.hadActivity = true
    }
    this.#lastInputAt = performance.now()
    return this.#withRaster(async () => {
      let scale = 1
      if (this.#emulation.enabled) {
        // Input CDP applies Chromium's page scale itself. Undo it here so
        // a mobile page without a viewport meta tag still hits the raster.
        if (Number.isFinite(this.#lastVisualScale) && this.#lastVisualScale > 0) {
          scale = this.#lastVisualScale
        } else {
          const { cssVisualViewport: visual } = await this.#cdp.send('Page.getLayoutMetrics')
          scale = visual.scale
        }
      }
      const clickCount = Number.isSafeInteger(count) && count > 0 ? Math.min(count, 3) : 1
      const result = await this.#dispatchPointer(kind, x / scale, y / scale, button, modifiers, deltaX / scale, deltaY / scale, clickCount)
      if (kind === 'wheel' && this.#inspecting) this.#triggerInspectRefresh()
      return result
    })
  }

  async #dispatchPointer(kind, x, y, button, modifiers, deltaX, deltaY, clickCount) {
    if (this.#emulation.touch && button === 'left' && kind !== 'wheel' && !this.#pageButtons.has(button)) {
      this.#mousePos = null
      return this.#touch(kind, x, y, modifiers)
    }
    const mask = this.#modifierMask(modifiers)
    await this.#modifiers(modifiers, async () => {
      const mouse = this.#page.mouse
      if (kind === 'click') {
        await mouse.click(x, y, { button, clickCount })
        this.#mousePos = { x, y, mask }
        return
      }
      const samePos = this.#mousePos && this.#mousePos.x === x && this.#mousePos.y === y
      if (!samePos || kind === 'move' && this.#mousePos.mask !== mask) {
        await mouse.move(x, y)
        this.#mousePos = { x, y, mask }
      }
      if (kind === 'down') { await mouse.down({ button, clickCount }); this.#pageButtons.add(button) }
      if (kind === 'up') { await mouse.up({ button, clickCount }); this.#pageButtons.delete(button) }
      if (kind === 'wheel') {
        // Chromium converts wheel distances from the host density to the
        // current viewport density. The input is already in CSS pixels.
        const ratio = this.#viewportDpr / this.#launchScale
        await mouse.wheel(deltaX * ratio, deltaY * ratio)
      }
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
        if (this.#selected.length) this.clearPick()
        else this.inspect(false)
      } else if (name === 'Space') {
        if (kind === 'down' && !this.#space) { this.#space = true; this.#leave(true) }
        if (kind === 'up') this.#space = false
      } else if (!this.#space && kind !== 'up' && (!this.#selected.length || this.#managedAnnotations) && this.#point) {
        if (name === 'ArrowUp' || name === 'ArrowDown') {
          ++this.#inspectorEpoch
          this.#walked = true
          await this.#hover('walk', name === 'ArrowUp' ? 'up' : 'down')
        } else if (name === 'Enter') {
          return this.pick(this.#point.x, this.#point.y, this.#walked, pickModifiers(modifiers))
        }
      } else if (kind === 'up' && this.#pressed.delete(name)) {
        await this.#page.keyboard.up(name)
      }
      return null
    }
    const keyboard = this.#page.keyboard
    // Keys do not use the pointer's raster lock. A key can change content
    // while damage from the temporary clip is suppressed, so refresh again.
    if (this.#stream?.capturing) this.#stream.dirty = true
    this.#lastInputAt = performance.now()
    if (kind === 'up') {
      this.#pressed.delete(name)
      await keyboard.up(name)
    } else {
      await this.#modifiers(Array.isArray(modifiers) ? modifiers.filter(value => inputModifiers.get(String(value).toLowerCase()) !== name) : [], async () => {
        if (kind === 'press') {
          if (name.length > 1 && typeof text === 'string' && text && !specialKeys.has(raw)) await this.text(text)
          else await keyboard.press(name)
        } else {
          // Playwright marks consecutive downs as repeat until the matching up.
          await keyboard.down(name)
          this.#pressed.add(name)
        }
      })
    }
    return null
  }

  async text(text) {
    if (typeof text !== 'string' || text.length > 16_000) throw new Error('Browser text must be at most 16000 characters.')
    if (text && !this.#inspecting) {
      if (this.#stream?.capturing) this.#stream.dirty = true
      this.#lastInputAt = performance.now()
      await this.#page.keyboard.insertText(text)
    }
    return null
  }

  async clipboard({ action, text = '' }) {
    if (!['copy', 'cut', 'paste', 'selectAll'].includes(action)) throw new Error('A valid browser clipboard action is required.')
    if (typeof text !== 'string' || text.length > 256_000) throw new Error('Browser clipboard text is too large.')
    if (this.#inspecting) return { text: '' }
    if (this.#stream?.capturing) this.#stream.dirty = true
    this.#lastInputAt = performance.now()
    if (action === 'selectAll') {
      const selected = await this.#page.evaluate(() => {
        let doc = document
        let win = window
        let el = doc.activeElement
        while (el) {
          if (el.shadowRoot?.activeElement) { el = el.shadowRoot.activeElement; continue }
          if (el.tagName === 'IFRAME') {
            try {
              if (el.contentDocument?.activeElement) {
                doc = el.contentDocument
                win = el.contentWindow || win
                el = doc.activeElement
                continue
              }
            } catch {}
          }
          break
        }
        if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
          if (typeof el.select === 'function') {
            try { el.select(); return true } catch {}
          }
          if (typeof el.setSelectionRange === 'function') {
            try {
              el.setSelectionRange(0, String(el.value || '').length)
              return true
            } catch {}
          }
        }
        if (el?.isContentEditable) {
          try {
            const sel = win.getSelection?.()
            if (sel) {
              const range = doc.createRange()
              range.selectNodeContents(el)
              sel.removeAllRanges()
              sel.addRange(range)
              return true
            }
          } catch {}
        }
        try { if (doc.execCommand('selectAll')) return true } catch {}
        try {
          const sel = win.getSelection?.()
          if (sel && doc.body) {
            const range = doc.createRange()
            range.selectNodeContents(doc.body)
            sel.removeAllRanges()
            sel.addRange(range)
            return true
          }
        } catch {}
        return false
      }).catch(() => false)
      return { ok: Boolean(selected) }
    }
    if (action === 'paste') {
      if (!text) return { text: '' }
      const handled = await this.#page.evaluate(pasted => {
        let doc = document
        let el = doc.activeElement
        while (el) {
          if (el.shadowRoot?.activeElement) { el = el.shadowRoot.activeElement; continue }
          if (el.tagName === 'IFRAME') {
            try {
              if (el.contentDocument?.activeElement) { doc = el.contentDocument; el = doc.activeElement; continue }
            } catch {}
          }
          break
        }
        const target = el || doc.body || doc.documentElement
        if (!target) return false
        let prevented = false
        try {
          const dt = new DataTransfer()
          dt.setData('text/plain', pasted)
          const ev = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: dt })
          prevented = !target.dispatchEvent(ev)
        } catch {}
        if (prevented) return true
        try {
          if (doc.execCommand('insertText', false, pasted)) return true
        } catch {}
        if (target && ('value' in target) && typeof target.selectionStart === 'number' && typeof target.selectionEnd === 'number' && !target.readOnly && !target.disabled) {
          const start = target.selectionStart
          const end = target.selectionEnd
          target.setRangeText(pasted, start, end, 'end')
          target.dispatchEvent(new Event('input', { bubbles: true }))
          return true
        }
        return false
      }, text).catch(() => false)
      if (!handled) await this.#page.keyboard.insertText(text)
      return { text }
    }
    // Copy or cut: read the active selection across inputs, textareas, shadow DOM, and iframes,
    // and dispatch the native copy/cut command so pages with custom handlers or editors participate.
    const copied = await this.#page.evaluate(mode => {
      let doc = document
      let win = window
      let el = doc.activeElement
      while (el) {
        if (el.shadowRoot?.activeElement) { el = el.shadowRoot.activeElement; continue }
        if (el.tagName === 'IFRAME') {
          try {
            if (el.contentDocument?.activeElement) {
              doc = el.contentDocument
              win = el.contentWindow || win
              el = doc.activeElement
              continue
            }
          } catch {}
        }
        break
      }
      const isTextControl = node => node && (node.tagName === 'TEXTAREA' || (node.tagName === 'INPUT' && typeof node.selectionStart === 'number'))
      let fallback = ''
      if (isTextControl(el)) {
        const start = el.selectionStart ?? 0
        const end = el.selectionEnd ?? 0
        if (end > start) fallback = String(el.value ?? '').slice(start, end)
      }
      if (!fallback) {
        const root = el?.getRootNode?.()
        const rootSel = typeof root?.getSelection === 'function' ? root.getSelection() : null
        fallback = (rootSel?.toString() || win.getSelection?.()?.toString() || '')
      }
      let captured = null
      const listener = event => {
        const orig = event.clipboardData?.setData?.bind(event.clipboardData)
        if (orig) {
          event.clipboardData.setData = (type, value) => {
            if (type === 'text/plain' || type === 'text') captured = String(value ?? '')
            return orig(type, value)
          }
        }
      }
      doc.addEventListener(mode, listener, true)
      try {
        doc.execCommand(mode)
      } catch {} finally {
        doc.removeEventListener(mode, listener, true)
      }
      if (captured !== null) return captured
      if (mode === 'cut' && fallback && isTextControl(el) && !el.readOnly && !el.disabled) {
        const start = el.selectionStart ?? 0
        const end = el.selectionEnd ?? 0
        if (end > start && String(el.value ?? '').slice(start, end) === fallback) {
          el.setRangeText('', start, end, 'start')
          el.dispatchEvent(new Event('input', { bubbles: true }))
        }
      }
      return fallback
    }, action).catch(() => '')
    return { text: typeof copied === 'string' ? copied : '' }
  }

  dispose() {
    this.visibility(false)
  }
}
