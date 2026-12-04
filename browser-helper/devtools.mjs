import { randomUUID } from 'node:crypto'
import { bundledFrontend, chromiumExecutable } from './devtools-assets.mjs'
import { chromiumVersion } from './devtools-resource-map.mjs'
import { PageContext } from './page-context.mjs'

export { chromiumExecutable }

const frontendHost = 'devtools.kavex.invalid'
const frontendOrigin = `https://${frontendHost}`
const socketOrigin = `wss://${frontendHost}`
const maxCommand = 2 * 1024 * 1024
const maxMessage = 16 * 1024 * 1024
const domains = new Set([
  'Accessibility', 'Animation', 'Audits', 'CSS', 'DOM', 'DOMDebugger', 'DOMSnapshot',
  'Debugger', 'Emulation', 'IO', 'LayerTree', 'Log', 'Network', 'Overlay', 'Page',
  'Performance', 'Profiler', 'Runtime', 'Schema', 'Security',
])

export function devToolsTarget(url) {
  try {
    const { protocol, hostname, username, password } = new URL(url)
    return (protocol === 'http:' || protocol === 'https:') && !username && !password &&
      hostname.replace(/\.$/, '') !== frontendHost
  } catch { return false }
}
const unavailable = new Set([
  'Emulation.clearDeviceMetricsOverride', 'Emulation.setDeviceMetricsOverride',
  'Emulation.setEmitTouchEventsForMouse', 'Emulation.setTouchEmulationEnabled',
  'Network.clearBrowserCache', 'Network.clearBrowserCookies', 'Network.deleteCookies',
  'Network.getAllCookies', 'Network.getCookies', 'Network.setCookie', 'Network.setCookies',
  'Page.addScriptToEvaluateOnNewDocument', 'Page.navigateToHistoryEntry',
  'Page.setDownloadBehavior', 'Page.setWebLifecycleState',
  'Security.setIgnoreCertificateErrors', 'Security.setOverrideCertificateErrors',
])

export function devToolsLocal(url) {
  try {
    const { protocol, hostname, username, password } = new URL(url)
    return (protocol === 'http:' || protocol === 'https:') && !username && !password &&
      ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
  } catch { return false }
}

const bootPreloads = [
  '<link rel="preload" href="/core/i18n/locales/en-US.json" as="fetch" crossorigin>',
  ...[
    '/entrypoints/devtools_app/devtools_app.js',
    '/entrypoints/inspector_main/inspector_main.js',
    '/entrypoints/main/main.js',
    '/core/root/root.js',
    '/core/common/common.js',
    '/core/sdk/sdk.js',
    '/core/host/host.js',
    '/core/protocol_client/protocol_client.js',
    '/core/i18n/i18n.js',
    '/core/platform/platform.js',
    '/models/bindings/bindings.js',
    '/models/workspace/workspace.js',
    '/ui/legacy/legacy.js',
    '/ui/legacy/components/object_ui/object_ui.js',
    '/ui/components/code_highlighter/code_highlighter.js',
    '/ui/components/text_editor/text_editor.js',
    '/panels/elements/elements.js',
    '/panels/elements/elements-meta.js',
    '/panels/console/console.js',
    '/panels/console/console-meta.js',
    '/panels/console_counters/console_counters.js',
    '/third_party/codemirror.next/codemirror.next.js',
  ].map(href => `<link rel="modulepreload" href="${href}">`),
].join('\n')
const staticAllowedCommands = new Set()
const specialCommands = new Set([
  'Target.setAutoAttach', 'Target.getTargetInfo', 'Target.detachFromTarget',
  'Page.navigate', 'Network.loadNetworkResource',
])

export function devToolsCommand(method, params, targetId, ownsChild) {
  if (typeof method !== 'string') return false
  if (staticAllowedCommands.has(method)) return true
  if (!/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) return false
  if (method === 'Target.setAutoAttach') return params.flatten === true
  if (method === 'Target.getTargetInfo') return !params.targetId || params.targetId === targetId
  if (method === 'Target.detachFromTarget') return typeof params.sessionId === 'string' && ownsChild(params.sessionId)
  if (method === 'Page.navigate' || method === 'Network.loadNetworkResource') return devToolsLocal(params.url)
  // The frontend can inspect and debug its own document, not control the
  // browser, attach other tabs, change transport or reset app-owned emulation.
  if (unavailable.has(method)) return false
  const allowed = domains.has(method.split('.')[0])
  if (allowed && !specialCommands.has(method) && staticAllowedCommands.size < 1024) {
    staticAllowedCommands.add(method)
  }
  return allowed
}

function pipe(protocol, targetId, socket, eligible, onInspect, onDocument) {
  // Playwright forwards the top-level target session's events, but not flat
  // sub-sessions it didn't create. Register only descendants announced on this
  // attachment, using the pinned in-process Playwright implementation.
  const session = protocol._connection.toImpl?.(protocol)?._session
  if (!session?.createChildSession) throw new Error('The Chromium target pipe is unavailable.')
  const children = new Map()
  let disposed = false
  const send = message => {
    if (disposed || !eligible()) return
    const encoded = JSON.stringify(message)
    if (encoded.length <= maxMessage) socket.send(encoded)
  }
  const forget = id => {
    for (const [child, item] of children) if (item.parent === id) forget(child)
    children.get(id)?.channel.dispose()
    children.delete(id)
  }
  const event = (method, params, parent) => {
    if (disposed || !eligible()) return
    if (method === 'Target.attachedToTarget') {
      const id = params.sessionId
      const channel = (parent ? children.get(parent)?.channel : session)
        ?.createChildSession(id, (name, data) => event(name, data, id))
      if (channel) children.set(id, { channel, targetId: params.targetInfo.targetId, parent })
    } else if (method === 'Target.detachedFromTarget') {
      forget(params.sessionId)
    } else if (method === 'Overlay.inspectNodeRequested' || method === 'Overlay.inspectModeCanceled') {
      onInspect(false)
    }
    send({ method, params, ...(parent && { sessionId: parent }) })
  }
  // Register child sessions before the first events on them can arrive. The
  // public client emitter runs in a later Playwright dispatcher turn.
  const originalListener = session._eventListener
  session._eventListener = (method, params) => event(method, params)
  socket.onMessage(async raw => {
    if (disposed || !eligible() || typeof raw !== 'string' || raw.length > maxCommand) return
    let command
    try { command = JSON.parse(raw) } catch { return }
    if (!Number.isSafeInteger(command?.id) || command.id < 0) return
    const { id, method, params = {}, sessionId } = command
    const reply = body => send({ id, ...body, ...(sessionId && { sessionId }) })
    const child = sessionId === undefined ? null : children.get(sessionId)
    if ((sessionId !== undefined && !child) || !params || typeof params !== 'object' || Array.isArray(params) ||
        !devToolsCommand(method, params, child?.targetId ?? targetId,
          id => children.has(id) && children.get(id).parent === sessionId)) {
      reply({ error: { code: -32601, message: 'This command is unavailable in the docked target.' } })
      return
    }
    try {
      if (method === 'Overlay.setInspectMode') onInspect(params.mode !== 'none')
      const result = await (child?.channel ?? protocol).send(method, params)
      reply({ result: result ?? {} })
      if (method === 'DOM.getDocument' && result?.root) onDocument(true)
    } catch (error) {
      reply({ error: { code: -32000, message: String(error.message ?? error).slice(0, 1500) } })
    }
  })
  return () => {
    disposed = true
    session._eventListener = originalListener
    for (const id of children.keys()) forget(id)
  }
}

class DockView extends PageContext {
  #page
  #consoleReady
  #consoleSelected = false
  #eligible
  #visible = false
  #visibilityEpoch = 0

  constructor(page, protocol, profile, emit, consoleReady, eligible, scale = 1) {
    super(page, protocol, profile, (event, data) => event === 'frame' && eligible() && emit(event, data), scale, {
      progressiveFirstFrame: true,
    })
    this.#page = page
    this.#eligible = eligible
    this.#consoleReady = consoleReady.then(() => {
      this.#consoleReady = undefined
      return true
    }, () => false)
  }

  visibility(visible) {
    if (visible !== this.#visible) {
      this.#visible = visible
      this.#visibilityEpoch++
    }
    super.visibility(visible)
  }

  async #input(send, waitForConsole = true, selectsConsole = false) {
    const epoch = this.#visibilityEpoch
    if (waitForConsole && this.#consoleReady) {
      if (!(await this.#consoleReady) || epoch !== this.#visibilityEpoch) return null
    }
    if (!this.#eligible()) return null
    if (!selectsConsole || this.#consoleSelected) return send()
    const result = await send()
    const current = () => epoch === this.#visibilityEpoch && this.#eligible()
    if (current()) {
      try {
        // Chromium's shortcut and click resolve before the selected tab
        // finishes mounting. Don't let the next queued input race its focus.
        this.#consoleSelected = await this.#page.evaluate(async () => {
          if (globalThis.__kavexEnsureConsole) return globalThis.__kavexEnsureConsole()
          const { InspectorView, ViewManager } = await import('/ui/legacy/legacy.js')
          const inspector = InspectorView.InspectorView.instance()
          const main = inspector.tabbedPane
          const drawer = inspector.drawerTabbedPane
          const tabs = main.selectedTabId === 'console' ? main :
            inspector.drawerVisible() && !inspector.isDrawerMinimized() && drawer.selectedTabId === 'console-view' ? drawer : null
          if (!tabs) return false
          const id = tabs.selectedTabId
          await tabs.tabView(id).materialize()
          const { view } = await ViewManager.ViewManager.instance().view(id).widget()
          if (!view.isShowing()) return false
          let focused = document.activeElement
          while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
          if (!focused?.matches('input, textarea, [contenteditable="true"]')) view.focusPrompt()
          return true
        })
      } catch (error) {
        if (current()) throw error
      }
    }
    return result
  }

  pointer(params) {
    // A click can select the initially unmaterialized Console just like a
    // shortcut can. Hover and scrolling don't need to wait for that widget.
    return this.#input(() => super.pointer(params), ['click', 'down', 'up'].includes(params.kind),
      params.kind === 'click' || params.kind === 'up')
  }

  key(params) {
    const shortcutMod = Array.isArray(params.modifiers) &&
      params.modifiers.some(mod => String(mod).toLowerCase() !== 'shift')
    return this.#input(() => super.key(params), true, params.kind !== 'up' &&
      (typeof params.key === 'string' && ['escape', 'enter'].includes(params.key.toLowerCase()) ||
        shortcutMod))
  }

  text(text) { return this.#input(() => super.text(text)) }
}

export async function openDevTools({ target, profile, executablePath, viewport = { width: 600, height: 700 }, scale = 1, emit, onClose, onInspect = () => {} }) {
  if (target.isClosed() || !devToolsTarget(target.url())) throw new Error('Open a visible HTTP(S) preview to use Chromium DevTools.')
  const browser = target.context().browser()
  if (!browser) throw new Error('The preview Chromium browser is unavailable.')
  const pipeUrl = `${socketOrigin}/${randomUUID()}`
  // inspector.html adds Chromium's remote screencast UI and replaces the
  // target overlay with its own. Kavex renders the target separately.
  const entry = new URL('/devtools_app.html', frontendOrigin)
  entry.searchParams.set('wss', pipeUrl.slice(6))
  entry.searchParams.set('panel', 'elements')
  let page, contextReady, protocolReady, view, disconnect, closed, connected
  let onDocument
  const documentReady = new Promise(resolve => { onDocument = resolve })
  let closing = false
  const eligible = () => !closing && !target.isClosed() && devToolsTarget(target.url())
  const requireTarget = () => {
    if (!eligible()) throw new Error('The preview closed before DevTools attached.')
  }
  const close = () => {
    if (closing) return closed
    closing = true
    onDocument(false)
    target.off('close', close)
    target.off('crash', close)
    target.off('request', atRequest)
    target.off('framenavigated', atNavigation)
    disconnect?.()
    view?.dispose()
    closed = Promise.allSettled([
      protocolReady?.then(async protocol => {
        if (connected) await protocol.send('Overlay.setInspectMode', { mode: 'none' }).catch(() => {})
        await protocol.detach()
      }),
      contextReady?.then(context => context.close()),
    ])
    onInspect(false)
    onClose()
    return closed
  }
  const atRequest = request => {
    if (!request.isNavigationRequest() || devToolsTarget(request.url())) return
    try { if (request.frame() === target.mainFrame()) void close() } catch {}
  }
  const atNavigation = frame => {
    if (frame === target.mainFrame() && !devToolsTarget(frame.url())) void close()
  }
  try {
    target.once('close', close)
    target.once('crash', close)
    target.on('request', atRequest)
    target.on('framenavigated', atNavigation)
    // Register cancellation first. Context + page creation, the pin check and
    // pack loading overlap, and close disposes any resource still in flight.
    contextReady = browser.newContext({
      viewport, locale: 'en-US', colorScheme: 'dark',
      serviceWorkers: 'block', acceptDownloads: false,
    })
    const pageReady = contextReady.then(async context => {
      requireTarget()
      const p = await context.newPage()
      requireTarget()
      context.on('page', popup => { if (popup !== p) void popup.close().catch(() => {}) })
      p.once('crash', close)
      p.once('close', close)
      const frontendProtocol = await context.newCDPSession(p)
      const { frameTree } = await frontendProtocol.send('Page.getFrameTree')
      return { context, page: p, frontendProtocol, mainFrameId: frameTree.frame.id }
    })
    protocolReady = target.context().newCDPSession(target)
    const targetInfoReady = protocolReady.then(async protocol => {
      requireTarget()
      const [{ targetInfo }, { product }] = await Promise.all([
        protocol.send('Target.getTargetInfo'), protocol.send('Browser.getVersion'),
      ])
      if (product.split('/').at(-1) !== chromiumVersion) {
        throw new Error('This Chromium version does not match the bundled DevTools frontend.')
      }
      return targetInfo
    })
    const [{ context, page: createdPage, frontendProtocol, mainFrameId }, protocol, assets, targetInfo] = await Promise.all([
      pageReady, protocolReady, bundledFrontend(executablePath), targetInfoReady,
    ])
    page = createdPage
    requireTarget()
    const csp = `default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${pipeUrl}; frame-src 'none'; object-src 'none'; form-action 'none'`
    const entryAsset = assets('devtools_app.html')
    const entryHtml = entryAsset ? Buffer.from(entryAsset.body.toString()
      .replace('ws://127.0.0.1:*', socketOrigin)
      .replace('frame-src * data:', "frame-src 'none'")
      // Preload critical Elements and Console modules so Chromium fetches them
      // in parallel instead of discovering them across an ES module waterfall.
      .replace('<script type="module"', `${bootPreloads}\n<script type="module"`)) : null
    const entryHtmlBase64 = entryHtml?.toString('base64')
    frontendProtocol.on('Fetch.requestPaused', ev => {
      if (!eligible()) {
        void frontendProtocol.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'Aborted' }).catch(() => {})
        return
      }
      let url
      try { url = new URL(ev.request.url) } catch {
        void frontendProtocol.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => {})
        return
      }
      const navigation = ev.resourceType === 'Document'
      if (url.origin !== frontendOrigin || ev.request.method !== 'GET' ||
          (navigation && (url.href !== entry.href || ev.frameId !== mainFrameId))) {
        void frontendProtocol.send('Fetch.failRequest', { requestId: ev.requestId, errorReason: 'BlockedByClient' }).catch(() => {})
        return
      }
      if (navigation) {
        if (!entryHtmlBase64) {
          void frontendProtocol.send('Fetch.fulfillRequest', { requestId: ev.requestId, responseCode: 404, responseHeaders: [], body: '' }).catch(() => {})
          return
        }
        void frontendProtocol.send('Fetch.fulfillRequest', {
          requestId: ev.requestId, responseCode: 200,
          responseHeaders: [
            { name: 'content-type', value: entryAsset.contentType },
            { name: 'content-security-policy', value: csp },
          ],
          body: entryHtmlBase64,
        }).catch(() => {})
        return
      }
      const encoded = assets.encoded ? assets.encoded(url.pathname.slice(1)) : (() => {
        const asset = assets(url.pathname.slice(1))
        return asset ? { base64: asset.body.toString('base64'), contentType: asset.contentType } : null
      })()
      if (!encoded) {
        void frontendProtocol.send('Fetch.fulfillRequest', { requestId: ev.requestId, responseCode: 404, responseHeaders: [], body: '' }).catch(() => {})
        return
      }
      void frontendProtocol.send('Fetch.fulfillRequest', {
        requestId: ev.requestId, responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: encoded.contentType }],
        body: encoded.base64,
      }).catch(() => {})
    })
    await Promise.all([
      frontendProtocol.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }),
      // Keep the context-wide route as a safety guard for sub-targets/workers.
      context.route('**/*', async route => {
        const request = route.request()
        const url = new URL(request.url())
        const navigation = request.isNavigationRequest()
        if (url.origin !== frontendOrigin || request.method() !== 'GET' ||
            (navigation && (url.href !== entry.href || request.frame() !== page?.mainFrame()))) {
          await route.abort()
          return
        }
        const asset = assets(url.pathname.slice(1))
        if (!asset) { await route.fulfill({ status: 404 }); return }
        const body = navigation && entryHtml ? entryHtml : asset.body
        const headers = navigation ? { 'content-security-policy': csp } : {}
        await route.fulfill({ ...asset, body, headers })
      }),
      context.routeWebSocket('**/*', socket => {
        if (socket.url() !== pipeUrl || connected || !eligible()) { void socket.close(); return }
        connected = true
        // No socket is connected to a server. The Playwright route terminates
        // the frontend's standard WebSocket inside this private browser context.
        try {
          disconnect = pipe(protocol, targetInfo.targetId, socket, eligible, onInspect, onDocument)
          socket.onClose(() => { void close() })
        }
        catch { void close() }
      }),
    ])
    requireTarget()
    await page.goto(entry.href, { waitUntil: 'commit', timeout: 12_000 })
    // The toolbar can render before target initialization. Require both UI
    // and a real DOM response before handing the surface to the mod.
    // Check each paint in Chromium rather than waiting for Playwright's
    // locator retry backoff while the pinned frontend builds its tab strip.
    const elementsReady = page.waitForFunction(() => {
      const tab = document.querySelector('.main-tabbed-pane')?.shadowRoot?.querySelector('#tab-elements[aria-selected="true"]')
      return Boolean(tab?.getClientRects().length)
    }, null, { timeout: 12_000 }).then(handle => handle.dispose())
    const consoleReady = elementsReady.then(() => page.evaluate(async () => {
      // Both registrations share the Console editor. Materialize them before
      // accepting the input that would otherwise hit a loading placeholder.
      const { InspectorView, ViewManager } = await import('/ui/legacy/legacy.js')
      const views = ViewManager.ViewManager.instance()
      await Promise.all(['console', 'console-view'].map(id => views.view(id).widget()))
      globalThis.__kavexEnsureConsole = async () => {
        const inspector = InspectorView.InspectorView.instance()
        const main = inspector.tabbedPane
        const drawer = inspector.drawerTabbedPane
        const tabs = main.selectedTabId === 'console' ? main :
          inspector.drawerVisible() && !inspector.isDrawerMinimized() && drawer.selectedTabId === 'console-view' ? drawer : null
        if (!tabs) return false
        const id = tabs.selectedTabId
        await tabs.tabView(id).materialize()
        const { view } = await views.view(id).widget()
        if (!view.isShowing()) return false
        let focused = document.activeElement
        while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement
        if (!focused?.matches('input, textarea, [contenteditable="true"]')) view.focusPrompt()
        return true
      }
    }))
    void consoleReady.catch(() => close())
    const timeout = setTimeout(() => onDocument(false), 12_000)
    try {
      await Promise.all([elementsReady, documentReady.then(attached => {
        if (!attached || !eligible()) throw new Error('Chromium DevTools could not attach to the preview.')
      })])
    } finally { clearTimeout(timeout) }
    requireTarget()
    view = new DockView(page, frontendProtocol, profile, emit, consoleReady, eligible, scale)
    return {
      page, view, close,
      async inspect(enabled) {
        if (!eligible() || typeof enabled !== 'boolean') throw new Error('DevTools inspection requires an open preview and an enabled flag.')
        // Use the frontend's action so its toolbar state, overlay and selected
        // Elements node all advance together on its own CDP session.
        const picker = page.getByRole('button', { name: /select an element in the page to inspect it/i }).first()
        if ((await picker.getAttribute('aria-pressed') === 'true') !== enabled) await picker.click()
      },
    }
  } catch (error) {
    await close()
    throw error
  }
}
