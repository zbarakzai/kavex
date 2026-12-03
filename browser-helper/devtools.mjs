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

export function devToolsCommand(method, params, targetId, ownsChild) {
  if (typeof method !== 'string' || !/^[A-Za-z]+\.[A-Za-z]+$/.test(method)) return false
  if (method === 'Target.setAutoAttach') return params.flatten === true
  if (method === 'Target.getTargetInfo') return !params.targetId || params.targetId === targetId
  if (method === 'Target.detachFromTarget') return typeof params.sessionId === 'string' && ownsChild(params.sessionId)
  if (method === 'Page.navigate' || method === 'Network.loadNetworkResource') return devToolsLocal(params.url)
  // The frontend can inspect and debug its own document, not control the
  // browser, attach other tabs, change transport or reset app-owned emulation.
  if (unavailable.has(method)) return false
  return domains.has(method.split('.')[0])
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

export async function openDevTools({ target, profile, executablePath, emit, onClose, onInspect = () => {} }) {
  if (target.isClosed() || !devToolsTarget(target.url())) throw new Error('Open a visible HTTP(S) preview to use Chromium DevTools.')
  const assets = await bundledFrontend(executablePath)
  const browser = target.context().browser()
  if (!browser) throw new Error('The preview Chromium browser is unavailable.')
  const context = await browser.newContext({
    viewport: { width: 600, height: 700 }, locale: 'en-US', colorScheme: 'dark',
    serviceWorkers: 'block', acceptDownloads: false,
  })
  const pipeUrl = `${socketOrigin}/${randomUUID()}`
  // inspector.html adds Chromium's remote screencast UI and replaces the
  // target overlay with its own. Kavex renders the target separately.
  const entry = new URL('/devtools_app.html', frontendOrigin)
  entry.searchParams.set('wss', pipeUrl.slice(6))
  entry.searchParams.set('panel', 'elements')
  let page, protocol, view, disconnect, closed, connected
  let onDocument
  const documentReady = new Promise(resolve => { onDocument = resolve })
  let closing = false
  const eligible = () => !closing && !target.isClosed() && devToolsTarget(target.url())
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
      protocol?.send('Overlay.setInspectMode', { mode: 'none' }).catch(() => {})
        .then(() => protocol.detach()),
      context.close(),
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
    protocol = await target.context().newCDPSession(target)
    if (!eligible()) {
      await protocol.detach().catch(() => {})
      throw new Error('The preview closed before DevTools attached.')
    }
    const [{ targetInfo }, { product }] = await Promise.all([
      protocol.send('Target.getTargetInfo'), protocol.send('Browser.getVersion'),
    ])
    if (product.split('/').at(-1) !== chromiumVersion) {
      throw new Error('This Chromium version does not match the bundled DevTools frontend.')
    }
    await context.route('**/*', async route => {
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
      const headers = {}
      if (navigation) {
        // The upstream frontend expects loopback WS. Replace just that source
        // with our intercepted WSS destination and forbid external subframes.
        asset.body = Buffer.from(asset.body.toString()
          .replace('ws://127.0.0.1:*', socketOrigin)
          .replace('frame-src * data:', "frame-src 'none'"))
        headers['content-security-policy'] = `default-src 'self' data: blob:; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self' ${pipeUrl}; frame-src 'none'; object-src 'none'; form-action 'none'`
      }
      await route.fulfill({ ...asset, headers })
    })
    await context.routeWebSocket('**/*', socket => {
      if (socket.url() !== pipeUrl || connected || !eligible()) { void socket.close(); return }
      connected = true
      // No socket is connected to a server. The Playwright route terminates
      // the frontend's standard WebSocket inside this private browser context.
      try {
        disconnect = pipe(protocol, targetInfo.targetId, socket, eligible, onInspect, onDocument)
        socket.onClose(() => { void close() })
      }
      catch { void close() }
    })
    page = await context.newPage()
    context.on('page', popup => { if (popup !== page) void popup.close().catch(() => {}) })
    page.once('crash', close)
    page.once('close', close)
    await page.goto(entry.href, { waitUntil: 'domcontentloaded', timeout: 12_000 })
    // The toolbar can render before target initialization. Require both UI
    // and a real DOM response before handing the surface to the mod.
    const timeout = setTimeout(() => onDocument(false), 12_000)
    try {
      const [attached] = await Promise.all([
        documentReady,
        page.getByRole('tab', { name: 'Elements', exact: true }).first().waitFor({ timeout: 12_000 }),
      ])
      if (!attached || !eligible()) throw new Error('Chromium DevTools could not attach to the preview.')
    } finally { clearTimeout(timeout) }
    // The pinned frontend lazily loads both Console views. A fast Escape,
    // text, and Enter can otherwise hit the placeholder before it has an editor.
    // Load the registered widgets without opening either Console view.
    await page.evaluate(async () => {
      const { ViewManager } = await import('/ui/legacy/legacy.js')
      const views = ViewManager.ViewManager.instance()
      await Promise.all(['console', 'console-view'].map(id => views.view(id).widget()))
    })
    const frontendProtocol = await context.newCDPSession(page)
    view = new PageContext(page, frontendProtocol, profile, (event, data) => event === 'frame' && eligible() && emit(event, data))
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
