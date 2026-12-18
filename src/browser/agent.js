function kavexAgent(readPage, args, run) {
  const state = globalThis.__kavexAgent ?? Object.defineProperty(globalThis, '__kavexAgent', {
    value: { refs: new Map(), pending: new Map(), seq: 0, hovered: null }, configurable: true,
  }).__kavexAgent
  const fail = message => { throw new Error(message) }
  const bubbling = { bubbles: true, cancelable: true, composed: true, view: window }
  const modifiers = list => {
    const has = name => Array.isArray(list) && list.includes(name)
    return { altKey: has('alt'), ctrlKey: has('control'), metaKey: has('meta'), shiftKey: has('shift') }
  }
  const name = el => (el.localName + (el.id ? '#' + el.id : [...el.classList].slice(0, 2).map(c => '.' + c).join(''))).slice(0, 80)
  const visible = el => {
    if (!el?.isConnected) return false
    const rect = el.getBoundingClientRect()
    return rect.width > 0 && rect.height > 0 && getComputedStyle(el).visibility === 'visible'
  }
  const disabled = el => el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true'
  const active = () => {
    let el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    return el && el !== document.documentElement ? el : document.body ?? document.documentElement
  }
  const textTypes = new Set(['text', 'search', 'email', 'url', 'tel', 'password', 'number'])
  const textField = el => el.localName === 'textarea' || el.localName === 'input' && textTypes.has(el.type)
  const editable = el => textField(el) || el.isContentEditable
  const formats = {
    number: 'a number such as 42', date: 'YYYY-MM-DD', time: 'HH:MM (24-hour)', 'datetime-local': 'YYYY-MM-DDTHH:MM',
    month: 'YYYY-MM', week: 'YYYY-Www such as 2024-W05', color: '#rrggbb',
  }
  const scrolls = el => {
    const style = getComputedStyle(el)
    return el.scrollHeight > el.clientHeight && /auto|scroll|overlay/.test(style.overflowY) ||
      el.scrollWidth > el.clientWidth && /auto|scroll|overlay/.test(style.overflowX)
  }

  function element(ref, flag = 'ref') {
    if (typeof ref !== 'string' || !/^e\d{1,4}$/.test(ref)) fail(`--${flag} needs a ref such as e12 from kavex browser snapshot.`)
    const el = state.refs.get(ref)
    if (!el) fail(`Unknown ref ${ref}. Refs last until the next snapshot or navigation: run kavex browser snapshot again.`)
    if (!el.isConnected) fail(`${ref} is no longer on the page. Run kavex browser snapshot again.`)
    return el
  }
  function reveal(el) {
    const rect = el.getBoundingClientRect()
    if (rect.top >= 0 && rect.left >= 0 && rect.bottom <= innerHeight && rect.right <= innerWidth) return
    try { el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }) } catch { el.scrollIntoView({ block: 'center', inline: 'center' }) }
  }
  function reach(el, ref) {
    if (disabled(el)) fail(`${ref} is disabled.`)
    reveal(el)
    if (!visible(el)) fail(`${ref} is not visible.`)
    // A link that wraps has one box per line; the middle of its bounds can be a neighbour.
    const boxes = [...el.getClientRects()].filter(rect => rect.width > 0 && rect.height > 0)
    let near, blocker
    for (const rect of boxes.length ? boxes : [el.getBoundingClientRect()]) {
      const x = Math.min(Math.max(rect.left + rect.width / 2, 0), innerWidth - 1)
      const y = Math.min(Math.max(rect.top + rect.height / 2, 0), innerHeight - 1)
      const hit = document.elementFromPoint(x, y)
      if (!hit || hit === el || el.contains(hit)) return { target: hit ?? el, x, y }
      if (hit.contains(el) || [...(el.labels ?? [])].some(label => label.contains(hit))) near ??= { target: el, x, y }
      else blocker ??= hit
    }
    if (near) return near
    fail(`${ref} is covered by ${name(blocker)}. Close or scroll past it, then try again.`)
  }
  function mouse(target, type, x, y, init = {}) {
    const lone = /(enter|leave)$/.test(type)
    const options = { ...bubbling, clientX: x, clientY: y, screenX: x, screenY: y, ...init, ...(lone ? { bubbles: false, cancelable: false } : {}) }
    return target.dispatchEvent(type.startsWith('pointer')
      ? new PointerEvent(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, width: 1, height: 1, pressure: options.buttons ? 0.5 : 0, ...options })
      : new MouseEvent(type, options))
  }
  function hover(target, x, y, keys = {}) {
    const previous = state.hovered?.isConnected ? state.hovered : null
    if (previous !== target) {
      for (const type of ['pointerout', 'pointerleave', 'mouseout', 'mouseleave']) if (previous) mouse(previous, type, x, y, { ...keys, relatedTarget: target })
      for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter']) mouse(target, type, x, y, { ...keys, relatedTarget: previous })
      state.hovered = target
    }
    mouse(target, 'pointermove', x, y, keys)
    mouse(target, 'mousemove', x, y, keys)
  }
  function focusFrom(target) {
    const focusable = target.closest?.('a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable]:not([contenteditable=false])')
    if (focusable && !disabled(focusable)) focusable.focus({ preventScroll: true })
    else if (active() !== document.body) active().blur?.()
  }
  function click(el, ref, { button = 'left', count = 1, modifiers: keys } = {}) {
    const index = { left: 0, middle: 1, right: 2 }[button]
    if (index === undefined) fail('--button is left, middle or right.')
    if (!Number.isInteger(count) || count < 1 || count > 3) fail('--count is 1, 2 or 3.')
    const { target, x, y } = reach(el, ref)
    const held = modifiers(keys)
    hover(target, x, y, held)
    for (let detail = 1; detail <= count; detail++) {
      const press = { ...held, button: index, detail }
      mouse(target, 'pointerdown', x, y, { ...press, buttons: [1, 4, 2][index] })
      if (mouse(target, 'mousedown', x, y, { ...press, buttons: [1, 4, 2][index] }) && detail === 1) focusFrom(target)
      if (index === 2) mouse(target, 'contextmenu', x, y, { ...press, buttons: 2 })
      mouse(target, 'pointerup', x, y, { ...press, buttons: 0 })
      mouse(target, 'mouseup', x, y, { ...press, buttons: 0 })
      if (index !== 2) mouse(target, index === 0 ? 'click' : 'auxclick', x, y, { ...press, buttons: 0 })
    }
    if (index === 0 && count === 2) mouse(target, 'dblclick', x, y, { ...held, button: 0, detail: 2 })
    return {}
  }
  function setValue(el, value) {
    const proto = { textarea: HTMLTextAreaElement, select: HTMLSelectElement }[el.localName] ?? HTMLInputElement
    Object.getOwnPropertyDescriptor(proto.prototype, 'value').set.call(el, value)
  }
  const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }))
  function insert(el, text) {
    if (!text) return document.execCommand('delete', false)
    return text === '\n' && !textField(el) ? document.execCommand('insertParagraph', false) : document.execCommand('insertText', false, text)
  }
  function rejected(el, ref, text) {
    const hint = el.type === 'range' ? `a number from ${el.min || 0} to ${el.max || 100}` : formats[el.type]
    fail(`${ref} rejected ${JSON.stringify(text.slice(0, 80))}${hint ? `: a ${el.type} input takes ${hint}` : ''}.`)
  }
  function type(el, ref, text, append) {
    if (typeof text !== 'string') fail('type needs --text.')
    if (text.length > 20000) fail('--text is limited to 20000 characters.')
    if (disabled(el)) fail(`${ref} is disabled.`)
    if (el.readOnly) fail(`${ref} is read-only.`)
    reveal(el)
    if (el.localName === 'input' && !textTypes.has(el.type)) {
      if (append || ['checkbox', 'radio', 'file', 'button', 'submit', 'reset', 'image', 'hidden'].includes(el.type)) {
        fail(`${ref} is a ${el.type} input. ${append ? 'Pass its whole value without --append.' : 'Use click, check or select instead.'}`)
      }
      el.focus({ preventScroll: true })
      const before = el.value
      setValue(el, text)
      if (el.type === 'color' ? el.value !== text.toLowerCase() : el.value !== text) {
        setValue(el, before)
        rejected(el, ref, text)
      }
      if (el.value !== before) {
        fire(el, 'input')
        fire(el, 'change')
      }
      return {}
    }
    if (!editable(el)) fail(`${ref} is not a text field.`)
    const field = textField(el)
    const read = () => field ? el.value : el.textContent
    const before = read()
    const expected = append ? before + text : text
    if (field && el.maxLength >= 0 && expected.length > el.maxLength) fail(`${ref} takes at most ${el.maxLength} characters.`)
    el.focus({ preventScroll: true })
    if (field) {
      if (!append) el.select()
      else try { el.setSelectionRange(el.value.length, el.value.length) } catch {}
    } else {
      const range = document.createRange()
      range.selectNodeContents(el)
      if (append) range.collapse(false)
      getSelection().removeAllRanges()
      getSelection().addRange(range)
    }
    // A field cleans what it keeps: one line, and trimmed for addresses.
    const kept = value => {
      if (!field) return value.replace(/\s+/g, '')
      if (el.localName === 'textarea') return value.replace(/\r\n?/g, '\n')
      const line = value.replace(/[\r\n]/g, '')
      return ['email', 'url'].includes(el.type) ? line.trim() : line
    }
    // Typing can be rewritten on the way in (macOS smart quotes and dashes), so set the exact text instead.
    const native = insert(el, text) && read() !== before
    if (kept(read()) !== kept(expected)) {
      if (field) setValue(el, expected)
      else el.innerText = expected
      if (field && kept(el.value) !== kept(expected)) {
        setValue(el, before)
        if (native) el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'deleteContent' }))
        rejected(el, ref, text)
      }
      el.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
      // After a real edit the browser sends change when focus leaves; a set value gets none.
      if (field && el.value !== before) fire(el, 'change')
    }
    return {}
  }
  function select(el, ref, wanted) {
    if (el.localName !== 'select') fail(`${ref} is not a <select>. Click it, take a snapshot and click the option instead.`)
    if (disabled(el)) fail(`${ref} is disabled.`)
    if (wanted === undefined || Array.isArray(wanted) && !wanted.length) fail('select needs --value (or --values for a multiple select).')
    const values = (Array.isArray(wanted) ? wanted : [wanted]).map(String)
    if (values.length > 1 && !el.multiple) fail(`${ref} accepts one option.`)
    const options = [...el.options]
    const matches = values.map(value => options.find(o => o.value === value) ?? options.find(o => o.label.trim() === value || o.text.trim() === value))
    const missing = values.filter((_, i) => !matches[i])
    if (missing.length) {
      const known = options.slice(0, 30).map(o => o.value === o.text.trim() ? o.value : `${o.value} (${o.text.trim()})`)
      fail(`${ref} has no option ${missing.join(', ')}. Options: ${known.join(', ')}`)
    }
    const off = matches.find(o => o.disabled || o.parentElement?.localName === 'optgroup' && o.parentElement.disabled)
    if (off) fail(`${ref}'s option ${off.value} is disabled.`)
    reveal(el)
    el.focus({ preventScroll: true })
    const before = [...el.selectedOptions]
    for (const option of options) option.selected = matches.includes(option)
    const after = [...el.selectedOptions]
    if (after.length !== before.length || after.some((o, i) => o !== before[i])) {
      fire(el, 'input')
      fire(el, 'change')
    }
    return { selected: after.map(o => o.value) }
  }
  function check(el, ref, want) {
    const box = el.localName === 'label' && el.control ? el.control : el
    const native = box.localName === 'input' && ['checkbox', 'radio'].includes(box.type)
    const role = box.getAttribute('role')
    if (!native && !['checkbox', 'switch', 'radio', 'menuitemcheckbox', 'menuitemradio'].includes(role)) fail(`${ref} is not a checkbox, radio button or switch.`)
    const checked = () => native ? box.checked : box.getAttribute('aria-checked') === 'true'
    if (checked() === want) return { checked: want }
    if (!want && (box.type === 'radio' || role === 'radio' || role === 'menuitemradio')) fail(`${ref} is a radio button: check another option instead.`)
    click(visible(el) ? el : [...(box.labels ?? [])].find(visible) ?? el, ref)
    if (checked() !== want) fail(`${ref} did not become ${want ? 'checked' : 'unchecked'}.`)
    return { checked: want }
  }

  const keyNames = {
    esc: 'Escape', escape: 'Escape', enter: 'Enter', return: 'Enter', tab: 'Tab', space: ' ', backspace: 'Backspace',
    delete: 'Delete', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
    arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', home: 'Home', end: 'End',
    pageup: 'PageUp', pagedown: 'PageDown', insert: 'Insert',
  }
  const modifierNames = { shift: 'shift', control: 'control', ctrl: 'control', alt: 'alt', option: 'alt', meta: 'meta', cmd: 'meta', command: 'meta' }
  const legacyCodes = { Enter: 13, Tab: 9, Escape: 27, ' ': 32, Backspace: 8, Delete: 46, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Home: 36, End: 35, PageUp: 33, PageDown: 34 }
  function parseKey(combo) {
    if (typeof combo !== 'string' || !combo || combo.length > 40) fail('Name keys like Enter, Tab, Escape, ArrowDown, a or Control+a.')
    const parts = combo === '+' ? ['+'] : combo.endsWith('++') ? [...combo.slice(0, -2).split('+'), '+'] : combo.split('+')
    const last = parts.pop()
    const held = parts.map(part => modifierNames[part.toLowerCase()] ?? fail(`Unknown modifier ${part} in ${combo}.`))
    const key = last.length === 1 ? last : keyNames[last.toLowerCase()] ?? (/^f([1-9]|1[0-2])$/i.test(last) ? last.toUpperCase() : fail(`Unknown key ${last}.`))
    return { key, held }
  }
  function moveFocus(step) {
    const candidates = [...document.querySelectorAll('a[href], area[href], button, input, select, textarea, iframe, summary, [tabindex], [contenteditable]')]
      .filter(el => el.tabIndex >= 0 && !disabled(el) && el.type !== 'hidden' && visible(el))
    const order = [...candidates.filter(el => el.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex), ...candidates.filter(el => el.tabIndex === 0)]
    if (!order.length) return
    const at = order.indexOf(active())
    order[at < 0 ? (step > 0 ? 0 : order.length - 1) : (at + step + order.length) % order.length].focus()
  }
  function submit(form) {
    const button = [...form.elements].find(el => (el.localName === 'button' || el.localName === 'input') && (el.type === 'submit' || el.type === 'image'))
    if (button) return disabled(button) || button.click()
    form.requestSubmit ? form.requestSubmit() : form.submit()
  }
  function defaultAction(target, key, held) {
    const field = editable(target)
    if (held.ctrlKey || held.metaKey) {
      if (field && key.toLowerCase() === 'a') textField(target) ? target.select() : document.execCommand('selectAll', false)
      return
    }
    if (key.length === 1 && field) return insert(target, key)
    if (key === 'Enter') {
      if (target.localName === 'textarea' || target.isContentEditable) return insert(target, '\n')
      if (target.localName === 'input' && target.form) return submit(target.form)
      if (target.matches('a[href], button, summary, [role=button], [role=link], [role=menuitem], [role=option], [role=tab]')) target.click()
    } else if (key === ' ') {
      if (target.matches('button, summary, input[type=checkbox], input[type=radio], input[type=button], input[type=submit], input[type=reset], [role=button], [role=checkbox], [role=switch], [role=radio], [role=tab], [role=option], [role=menuitem]')) target.click()
    } else if (key === 'Tab') {
      moveFocus(held.shiftKey ? -1 : 1)
    } else if ((key === 'Backspace' || key === 'Delete') && field) {
      document.execCommand(key === 'Backspace' ? 'delete' : 'forwardDelete', false)
    }
  }
  function press(combo) {
    const { key, held: list } = parseKey(combo)
    const held = modifiers(list)
    const init = { ...bubbling, key, code: /^[a-z]$/i.test(key) ? 'Key' + key.toUpperCase() : /^\d$/.test(key) ? 'Digit' + key : key === ' ' ? 'Space' : key.length > 1 ? key : '', ...held }
    const legacy = legacyCodes[key] ?? (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0)
    const send = (target, type) => {
      const event = new KeyboardEvent(type, init)
      const typed = type === 'keypress'
      const code = typed ? (key === 'Enter' ? 13 : key.charCodeAt(0)) : legacy
      if (code) for (const field of typed ? ['keyCode', 'which', 'charCode'] : ['keyCode', 'which']) Object.defineProperty(event, field, { value: code })
      return target.dispatchEvent(event)
    }
    const target = active()
    let proceed = send(target, 'keydown')
    if (proceed && (key === 'Enter' || key.length === 1 && !held.ctrlKey && !held.metaKey)) proceed = send(target, 'keypress')
    if (proceed && target.isConnected) defaultAction(target, key, held)
    send(active(), 'keyup')
  }
  function scroll(args) {
    const number = (value, fallback) => value === undefined ? fallback : Number.isFinite(value) ? value : fail('--dx and --dy are numbers of CSS pixels.')
    const by = (target, left, top) => {
      try { target.scrollBy({ left, top, behavior: 'instant' }) } catch { target.scrollBy(left, top) }
    }
    if (args.ref !== undefined) {
      const el = element(args.ref)
      if (args.dx === undefined && args.dy === undefined) {
        reveal(el)
        return { x: scrollX, y: scrollY }
      }
      const left = number(args.dx, 0), top = number(args.dy, 0)
      if (el === document.body || el === document.documentElement) {
        by(window, left, top)
        return { x: scrollX, y: scrollY }
      }
      if (!scrolls(el)) fail(`${args.ref} does not scroll. Scroll the page without --ref, or use an element the snapshot marks scrollable.`)
      by(el, left, top)
      return { left: el.scrollLeft, top: el.scrollTop }
    }
    by(window, number(args.dx, 0), number(args.dy, args.dx === undefined ? Math.round(innerHeight * 0.8) : 0))
    return { x: scrollX, y: scrollY }
  }
  function drag(from, to, args) {
    reach(from, args.ref)
    const end = reach(to, args.to)
    const start = reach(from, args.ref)
    const source = from.closest('[draggable=true]') ?? (from.matches('a[href], img') && from.getAttribute('draggable') !== 'false' ? from : null)
    if (source) {
      const data = new DataTransfer()
      const drag = (target, type, point) => target.dispatchEvent(new DragEvent(type, { ...bubbling, clientX: point.x, clientY: point.y, dataTransfer: data }))
      if (!drag(source, 'dragstart', start)) return { dropped: false }
      drag(source, 'drag', start)
      drag(end.target, 'dragenter', end)
      const accepted = !drag(end.target, 'dragover', end)
      if (accepted) drag(end.target, 'drop', end)
      else drag(end.target, 'dragleave', end)
      drag(source, 'dragend', end)
      return { dropped: accepted }
    }
    hover(start.target, start.x, start.y)
    mouse(start.target, 'pointerdown', start.x, start.y, { button: 0, buttons: 1, detail: 1 })
    if (mouse(start.target, 'mousedown', start.x, start.y, { button: 0, buttons: 1, detail: 1 })) focusFrom(start.target)
    for (let step = 1; step <= 8; step++) {
      const x = start.x + (end.x - start.x) * step / 8, y = start.y + (end.y - start.y) * step / 8
      const over = document.elementFromPoint(x, y) ?? end.target
      hover(over, x, y, { buttons: 1 })
    }
    mouse(state.hovered ?? end.target, 'pointerup', end.x, end.y, { button: 0, buttons: 0, detail: 1 })
    mouse(state.hovered ?? end.target, 'mouseup', end.x, end.y, { button: 0, buttons: 0, detail: 1 })
    return {}
  }
  function serialize(value, limit) {
    let json
    try {
      json = JSON.stringify(value === undefined ? null : value, (_, item) =>
        typeof item === 'bigint' ? String(item) : item instanceof Node ? (item instanceof Element ? `<${name(item)}>` : item.nodeName) : item)
    } catch (error) {
      return { error: `The expression ran, but its value is not JSON (${String(error).slice(0, 300)}). Return plain data, such as the fields you need.` }
    }
    json ??= 'null'
    return json.length > limit ? { truncated: true, json: json.slice(0, limit) } : { value: JSON.parse(json) }
  }
  function probe(args) {
    let present = true
    if (args.ref !== undefined) {
      if (typeof args.ref !== 'string' || !state.refs.has(args.ref)) {
        if (!args.gone) element(args.ref)
        present = false
      } else present = visible(state.refs.get(args.ref))
    }
    if (args.selector !== undefined) {
      let nodes
      try { nodes = document.querySelectorAll(args.selector) } catch { fail(`Invalid CSS selector: ${args.selector}`) }
      present &&= [...nodes].slice(0, 500).some(visible)
    }
    if (args.text !== undefined) present &&= (document.body?.innerText ?? '').includes(args.text)
    const reached = (args.url === undefined || location.href.includes(args.url)) && (!args.load || document.readyState === 'complete')
    return { done: reached && (args.gone ? !present : present) }
  }

  try {
    const result = (() => {
      switch (args.op) {
        case 'snapshot': {
          const refs = new Map()
          const page = readPage({ styleFields: [], documentEpoch: 0, namespace: 'agent', emulated: false, refs })
          state.refs = refs
          state.hovered = null
          return page
        }
        case 'location': return { url: location.href, title: document.title }
        case 'probe': return probe(args)
        case 'click': return click(element(args.ref), args.ref, args)
        case 'hover': {
          const { target, x, y } = reach(element(args.ref), args.ref)
          hover(target, x, y, modifiers(args.modifiers))
          return {}
        }
        case 'type': return type(element(args.ref), args.ref, args.text, args.append === true)
        case 'select': return select(element(args.ref), args.ref, args.values ?? args.value)
        case 'check': case 'uncheck': return check(element(args.ref), args.ref, args.op === 'check')
        case 'press': {
          const keys = Array.isArray(args.keys) ? args.keys : [args.keys ?? args.key]
          if (!keys.length || keys.length > 50) fail('press takes 1 to 50 keys.')
          if (args.ref !== undefined) {
            const el = element(args.ref)
            if (disabled(el)) fail(`${args.ref} is disabled.`)
            reveal(el)
            el.focus({ preventScroll: true })
          }
          keys.forEach(parseKey)
          keys.forEach(press)
          return {}
        }
        case 'scroll': return scroll(args)
        case 'drag': return drag(element(args.ref), element(args.to, 'to'), args)
        case 'evaluate': {
          let start = run
          if (!start) {
            // Compiled here so a syntax error is an answer, not a page error. Both shapes must
            // parse, so the expression can't close the parentheses around it.
            const compile = (async () => {}).constructor
            try {
              start = compile(`return (\n${args.expression}\n)`)
              compile(`return [\n${args.expression}\n]`)
            } catch (error) {
              if (!(error instanceof SyntaxError)) return { evalBlocked: true }
              fail(`${String(error).replace(/\.+$/, '')}. Pass one expression; run statements as (() => { ... })().`)
            }
          }
          const id = ++state.seq
          state.pending.set(id, null)
          if (state.pending.size > 16) state.pending.delete(state.pending.keys().next().value)
          start().then(value => state.pending.set(id, serialize(value, args.limit)),
            error => state.pending.set(id, { error: 'The expression threw: ' + String(error).slice(0, 2000) }))
          return { pending: id }
        }
        case 'result': {
          if (!state.pending.has(args.id)) fail('The page navigated or reloaded before the expression finished.')
          const done = state.pending.get(args.id)
          if (!done) return { pending: args.id }
          state.pending.delete(args.id)
          return done
        }
      }
      fail(`Unknown browser action ${args.op}.`)
    })()
    return JSON.stringify(result ?? {})
  } catch (error) {
    return JSON.stringify({ error: String(error?.message ?? error).slice(0, 1000) })
  }
}
