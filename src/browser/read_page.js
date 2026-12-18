function readPage({ point, action, direction, entries, styleFields, documentEpoch, namespace, emulated, refs }) {
  if (action === 'device-dpr') return devicePixelRatio
  if (action === 'device-outline') {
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
    // Listen in the inspector's world. Nested scroll events do not bubble,
    // and momentum continues after the last trackpad event.
    if (typeof globalThis.__kavexScroll === 'function' && !globalThis.__kavexWatchingScroll) {
      globalThis.__kavexWatchingScroll = true
      let pending = false
      const notify = globalThis.__kavexScroll
      window.addEventListener('scroll', () => {
        if (pending) return
        pending = true
        requestAnimationFrame(() => { pending = false; notify('') })
      }, { capture: true, passive: true })
    }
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
      for (const key of new Set([element.selector, element.selector.slice(0, 350).trim()])) {
        picker.selectors.delete(key)
        picker.selectors.set(key, id)
        if (picker.selectors.size > 512) picker.selectors.delete(picker.selectors.keys().next().value)
      }
    }
    const ident = el.id ? '#' + CSS.escape(el.id.slice(0, 80)) : [...el.classList].slice(0, 2).map(c => '.' + CSS.escape(c.slice(0, 80))).join('')
    return { element, label: (el.localName + ident).slice(0, 80), ...(id ? { id } : {}) }
  }
  const wanted = 'a[href],button,input:not([type=hidden]),textarea,select,[role],[contenteditable],[draggable=true],[tabindex]:not([tabindex="-1"]),h1,h2,h3,h4,iframe,summary,[ondrop],[ondragover]'
  const scrollable = node => {
    if (node.scrollHeight <= node.clientHeight && node.scrollWidth <= node.clientWidth) return false
    const style = getComputedStyle(node)
    return node.scrollHeight > node.clientHeight && /auto|scroll|overlay/.test(style.overflowY) ||
      node.scrollWidth > node.clientWidth && /auto|scroll|overlay/.test(style.overflowX)
  }
  const elements = []
  const walker = document.createTreeWalker(document.body ?? document.documentElement, NodeFilter.SHOW_ELEMENT)
  for (let node = walker.currentNode; node && elements.length < 180; node = walker.nextNode()) {
    const scrolls = node !== document.body && scrollable(node)
    if (!scrolls && !node.matches(wanted)) continue
    const rect = node.getBoundingClientRect()
    if (rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility === 'visible') {
      const ref = 'e' + (elements.length + 1)
      const drop = node.hasAttribute('ondrop') || node.hasAttribute('ondragover')
      elements.push({ ref, ...describe(node), ...(scrolls ? { scrollable: true } : {}), ...(drop ? { dropTarget: true } : {}) })
      refs?.set(ref, node)
    }
  }
  return { url: location.href, title: document.title, text: (document.body?.innerText ?? '').trim().slice(0, 16000), elements }
}
