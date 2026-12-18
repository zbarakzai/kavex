import { chromium } from 'playwright-core'
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { bootModulePaths, devToolsTarget, openDevTools } from './devtools.mjs'
import { bundledFrontend } from './devtools-assets.mjs'
import { PageContext, deviceScale, emulationSettings, viewportSize } from './page-context.mjs'

const defaultViewport = { width: 1000, height: 700 }
const navigationTimeout = 12_000
const popupTimeout = 5_000
const devToolsMethods = new Set([
  'devtoolsOpen', 'devtoolsClose', 'devtoolsInspect', 'devtoolsResize', 'devtoolsPointer', 'devtoolsKey', 'devtoolsText', 'devtoolsClipboard',
])
const knownMethods = new Set([
  ...devToolsMethods,
  'state', 'navigate', 'back', 'forward', 'reload', 'stop', 'restart', 'close', 'history', 'adopt',
  'resize', 'visibility', 'pointer', 'key', 'text', 'clipboard', 'inspect', 'pick', 'screenshot', 'snapshot', 'console', 'network', 'annotations',
  'emulation', 'appearance', 'script', 'clearData', 'dialog', 'saveDownload',
])
const localMethods = new Set([...knownMethods].filter(method =>
  !devToolsMethods.has(method) && !['resize', 'visibility', 'adopt', 'annotations', 'emulation', 'appearance', 'clipboard', 'clearData', 'saveDownload'].includes(method)))
const manualNetworkActions = new Set(['navigate', 'back', 'forward', 'reload', 'restart', 'pointer', 'key', 'clipboard'])
const previewInput = new Set(['pointer', 'key', 'text', 'clipboard'])
const dialogReads = new Set(['state', 'history', 'console', 'network'])
const dockInput = new Set(['devtoolsPointer', 'devtoolsKey', 'devtoolsText', 'devtoolsClipboard'])

function modifiersKey(modifiers) {
  if (!Array.isArray(modifiers) || !modifiers.length) return ''
  return [...new Set(modifiers.map(m => String(m).toLowerCase()))].sort().join(',')
}

function viewportKey(viewport) {
  if (!viewport || typeof viewport !== 'object') return ''
  return `${viewport.width ?? ''}x${viewport.height ?? ''}`
}

export function coalesceQueued(prev, method, params) {
  if (!prev || prev.method !== method || prev.params.localOnly || params.localOnly ||
      prev.params.localStartup || params.localStartup) return null
  if (method === 'pointer' || method === 'devtoolsPointer') {
    if (prev.params.kind === 'move' && params.kind === 'move' &&
        prev.params.button === params.button &&
        Number.isFinite(prev.params.x) && Number.isFinite(prev.params.y) &&
        Number.isFinite(params.x) && Number.isFinite(params.y) &&
        modifiersKey(prev.params.modifiers) === modifiersKey(params.modifiers) &&
        viewportKey(prev.params.viewport) === viewportKey(params.viewport)) {
      return { merged: params, supersededResult: null }
    }
    if (prev.params.kind === 'wheel' && params.kind === 'wheel' &&
        Number.isFinite(prev.params.x) && Number.isFinite(prev.params.y) &&
        Number.isFinite(params.x) && Number.isFinite(params.y) &&
        Number.isFinite(prev.params.deltaX ?? 0) && Number.isFinite(prev.params.deltaY ?? 0) &&
        Number.isFinite(params.deltaX ?? 0) && Number.isFinite(params.deltaY ?? 0) &&
        modifiersKey(prev.params.modifiers) === modifiersKey(params.modifiers) &&
        viewportKey(prev.params.viewport) === viewportKey(params.viewport)) {
      return {
        merged: {
          ...params,
          deltaX: (prev.params.deltaX ?? 0) + (params.deltaX ?? 0),
          deltaY: (prev.params.deltaY ?? 0) + (params.deltaY ?? 0),
        },
        supersededResult: null,
      }
    }
  }
  if ((method === 'resize' || method === 'devtoolsResize') &&
      Number.isFinite(prev.params.width) && Number.isFinite(prev.params.height) &&
      Number.isFinite(params.width) && Number.isFinite(params.height)) {
    return { merged: params, supersededResult: viewportSize(prev.params.width, prev.params.height) }
  }
  if (method === 'annotations') {
    return { merged: params, supersededResult: null }
  }
  return null
}

function localUrl(value) {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') &&
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

const localError = 'Browser agent actions are limited to visible loopback pages and localhost previews opened by this terminal.'


export function normalizeUrl(input) {
  if (typeof input !== 'string' || input.length > 8192) throw new Error('A valid browser URL is required.')
  const value = input.trim()
  if (!value || value === 'about:blank') return 'about:blank'
  const local = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])(?=[:/?#]|$)/i.test(value)
  const withScheme = /^[a-z][a-z\d+.\-]*:/i.test(value) && !/^[^/?#]+:\d+(?:[/?#]|$)/.test(value)
  try {
    const url = new URL(withScheme ? value : `${local ? 'http' : 'https'}://${value}`)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch {}
  throw new Error('Enter a valid HTTP or HTTPS URL.')
}

function popupUrl(url) {
  if (url === 'about:blank') return true
  if (!/^https?:\/\//i.test(url)) return false
  try { return Boolean(normalizeUrl(url)) } catch { return false }
}

// Playwright's null follows the system.
function schemeFor(schemes, url) {
  try {
    const scheme = schemes?.[new URL(url).host]
    return scheme === 'light' || scheme === 'dark' ? scheme : null
  } catch { return null }
}

export class BrowserController {
  #profile
  #executable
  #emit
  #entries = new Map()
  #prepared = new Map()
  #schemes = new Map()
  #visible = new Set()
  #popups = new Map()
  #downloads = new Map()
  #ownedPages = new WeakSet()
  #queues = new Map()
  #dockQueues = new Map()
  #saved = new Map()
  #context
  #launchScale = 1
  #sparePage
  #starting
  #loading
  #writing = Promise.resolve()
  #closing = false

  constructor({ profile, chromium: executable, emit }) {
    this.#profile = profile
    this.#executable = executable
    this.#emit = emit
  }

  async #readSaved() {
    if (!this.#loading) this.#loading = (async () => {
      const data = await readFile(join(this.#profile, 'tabs.json'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!data) return
      let value
      try { value = JSON.parse(data) } catch { return }
      if (!Array.isArray(value)) return
      for (const entry of value.slice(-100)) {
        if (Array.isArray(entry) && entry.length === 2 &&
          typeof entry[0] === 'string' && entry[0].length <= 200 &&
          typeof entry[1] === 'string') {
          try { this.#saved.set(entry[0], normalizeUrl(entry[1])) } catch {}
        }
      }
    })()
    return this.#loading
  }

  #save(id, url) {
    const previous = this.#saved.get(id)
    if ((!url || url === 'about:blank') ? previous === undefined : url === previous) return
    this.#saved.delete(id)
    if (url && url !== 'about:blank') this.#saved.set(id, url)
    if (this.#saved.size > 100) this.#saved.delete(this.#saved.keys().next().value)
    const data = JSON.stringify([...this.#saved])
    const path = join(this.#profile, 'tabs.json')
    this.#writing = this.#writing.catch(() => {}).then(async () => {
      await writeFile(path + '.tmp', data, { mode: 0o600 })
      await rename(path + '.tmp', path)
    })
    this.#writing.catch(error => process.stderr.write(`Browser tab persistence: ${error.message}\n`))
  }

  async #start() {
    if (this.#closing) throw new Error('The browser helper is closing.')
    if (this.#context) return this.#context
    if (!this.#starting) this.#starting = (async () => {
      await mkdir(this.#profile, { recursive: true, mode: 0o700 })
      const envScale = Number(process.env.KAVEX_DISPLAY_SCALE)
      const launchScale = deviceScale(Number.isFinite(envScale) && envScale > 0 ? envScale : 1)
      this.#launchScale = launchScale
      // Write runtime.json in parallel with launching Chromium instead of
      // adding serial disk latency ahead of the cold browser launch.
      const runtime = join(this.#profile, 'runtime.json')
      const staging = `${runtime}.${process.pid}.tmp`
      const writeRuntime = writeFile(staging, JSON.stringify({ node: process.execPath }), { mode: 0o600 })
        .then(() => rename(staging, runtime))
        .catch(() => rm(staging, { force: true }).catch(() => {}))
      const [context] = await Promise.all([
        chromium.launchPersistentContext(join(this.#profile, 'chromium'), {
          headless: true,
          chromiumSandbox: true,
          ...(this.#executable ? { executablePath: this.#executable } : {}),
          ...(launchScale !== 1 ? { args: [`--force-device-scale-factor=${launchScale}`] } : {}),
          viewport: defaultViewport,
          acceptDownloads: true,
          timeout: navigationTimeout,
        }),
        writeRuntime,
      ])
      // Keep the initial about:blank tab to reuse for the first page instead
      // of closing it and immediately spawning another tab.
      const initialPages = context.pages()
      if (initialPages.length > 0 && initialPages[0].url() === 'about:blank') {
        this.#sparePage = initialPages[0]
        this.#ownedPages.add(this.#sparePage)
        for (const extra of initialPages.slice(1)) await extra.close()
      } else {
        for (const page of initialPages) await page.close()
      }
      context.on('page', page => {
        // Also reap Chromium-created pages with no reported opener. Give
        // newPage() and popup events time to claim their own pages first.
        setTimeout(() => {
          if (!page.isClosed() && !this.#ownedPages.has(page)) void page.close({ runBeforeUnload: false }).catch(() => {})
        }, popupTimeout).unref()
      })
      context.once('close', () => {
        if (this.#context === context) {
          this.#context = undefined
          this.#sparePage = undefined
        }
      })
      this.#context = context
      // Pre-warm the DevTools .pak index and critical encoded boot modules in
      // small idle slices once the preview is up so cold DevTools open is fast.
      setTimeout(() => {
        void bundledFrontend(this.#executable).then(assets => {
          const list = ['core/i18n/locales/en-US.json', 'application_tokens.css', 'design_system_tokens.css', ...bootModulePaths]
          let index = 0
          const step = () => {
            if (this.#closing || index >= list.length) return
            const end = Math.min(list.length, index + 8)
            for (; index < end; ++index) assets.encoded(list[index])
            if (index < list.length) setTimeout(step, 8).unref()
          }
          step()
        }).catch(() => {})
      }, 250).unref()
      return context
    })()
    try { return await this.#starting } finally { this.#starting = undefined }
  }

  async #create(id, initialUrl, options = {}) {
    const [, context] = await Promise.all([this.#readSaved(), this.#start()])
    let page = this.#sparePage
    this.#sparePage = undefined
    if (!page || page.isClosed()) page = await context.newPage()
    const tab = await this.#mount(id, context, page, options)
    const target = initialUrl ?? this.#saved.get(id)
    if (target && target !== 'about:blank') await this.#navigation(tab, () => page.goto(target, this.#navigateOptions()), target)
    return tab
  }

  async #mount(id, context, page, options) {
    this.#ownedPages.add(page)
    try {
      return await this.#attach(id, context, page, options)
    } catch (error) {
      const tab = this.#entries.get(id)
      if (tab?.page === page) await this.#close(tab)
      else await page.close({ runBeforeUnload: false }).catch(() => {})
      throw error
    }
  }

  async #attach(id, context, page, options) {
    const cdp = await context.newCDPSession(page)
    const view = new PageContext(page, cdp, this.#profile, (event, data) =>
      !this.#closing && this.#entries.get(id)?.page === page && this.#emit(id, event, data),
      1, { launchScale: this.#launchScale })
    const tab = {
      id, page, cdp, view, loading: false, error: null, requested: null,
      localOnly: false, policyError: null,
    }
    this.#entries.set(id, tab)
    if (options.viewport) await view.resize(options.viewport.width, options.viewport.height, options.scale)
    if (options.emulation) await view.emulate(options.emulation)
    if (options.colorScheme) await view.colorScheme(options.colorScheme)
    view.visibility(this.#visible.has(id))
    if (options.localOnly) await this.#restrict(tab, true)
    // A page loads in the color scheme chosen for its host, however the navigation started.
    const useScheme = url => {
      const scheme = schemeFor(this.#schemes.get(id), url)
      if (scheme !== view.displayOptions().colorScheme) view.colorScheme(scheme).catch(() => {})
    }
    const mainNavigation = request => {
      try { return request.isNavigationRequest() && request.frame() === page.mainFrame() }
      catch { return false }
    }
    page.on('request', request => {
      if (!mainNavigation(request)) return
      const url = request.url()
      if (tab.localOnly && !localUrl(url)) return
      useScheme(url)
      view.resetDocument()
      tab.loading = true
      tab.requested = url
      tab.error = null
      this.#changed(tab)
    })
    page.on('requestfailed', request => {
      if (!mainNavigation(request)) return
      const reason = request.failure()?.errorText
      if (reason && reason !== 'net::ERR_ABORTED') tab.error = tab.policyError ?? reason
      tab.loading = false
      useScheme(page.url())
      this.#changed(tab)
    })
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return
      const url = frame.url()
      useScheme(url)
      if (url === 'about:blank' || /^https?:/i.test(url)) this.#save(id, url)
      this.#changed(tab)
    })
    page.on('popup', popup => this.#popup(tab, popup))
    // A dialog waits for Kavex's Browser or an agent to answer it (`dialog`); a second one is dismissed.
    page.on('dialog', dialog => {
      if (tab.dialog || this.#closing || this.#entries.get(id) !== tab) return void dialog.dismiss().catch(() => {})
      tab.dialog = dialog
      const kind = dialog.type()
      this.#emit(id, 'dialog', { kind, message: dialog.message(), defaultText: kind === 'prompt' ? dialog.defaultValue() : null, url: this.#tabUrl(tab) })
    })
    page.on('download', download => {
      const key = randomUUID()
      this.#downloads.set(key, { id, download })
      this.#emit(id, 'download', { phase: 'start', key, url: download.url(), name: download.suggestedFilename() })
    })
    page.on('domcontentloaded', () => { tab.loading = false; this.#changed(tab) })
    page.on('load', () => { tab.loading = false; this.#changed(tab) })
    page.on('crash', () => {
      this.#dropDialog(tab)
      view.visibility(false)
      tab.loading = false
      tab.error = 'This browser page crashed. Restart it to continue.'
      this.#changed(tab)
    })
    page.on('close', () => {
      view.dispose()
      if (this.#entries.get(id) !== tab || this.#closing) return
      this.#dropDialog(tab)
      tab.loading = false
      tab.error = 'This browser page closed unexpectedly. Restart it to continue.'
      this.#changed(tab)
    })
    return tab
  }

  #popup(opener, page) {
    const gesture = opener.popupGesture
    opener.popupGesture = null
    if (this.#closing || this.#entries.get(opener.id) !== opener || opener.localOnly ||
        !this.#visible.has(opener.id) || !gesture || Date.now() > gesture.deadline || !popupUrl(page.url())) {
      void page.close({ runBeforeUnload: false }).catch(() => {})
      return
    }
    const token = randomUUID()
    this.#ownedPages.add(page)
    const timer = setTimeout(() => { void this.#discardPopup(token) }, popupTimeout)
    this.#popups.set(token, { opener, page, timer })
    if (this.#emit(opener.id, 'popup', { token, activate: gesture.activate }) === false) void this.#discardPopup(token)
  }

  async #discardPopup(token) {
    const popup = this.#popups.get(token)
    if (!popup) return
    this.#popups.delete(token)
    clearTimeout(popup.timer)
    await popup.page.close({ runBeforeUnload: false }).catch(() => {})
  }

  async #adopt(id, token, settings) {
    const popup = this.#popups.get(token)
    if (!popup) throw new Error('This new browser page is no longer available.')
    const { page, timer } = popup
    if (page.isClosed() || !popupUrl(page.url())) {
      await this.#discardPopup(token)
      throw new Error('This new browser page is no longer available.')
    }
    this.#popups.delete(token)
    clearTimeout(timer)
    const tab = await this.#mount(id, page.context(), page, settings ?? {})
    this.#save(id, page.url())
    this.#changed(tab)
    return this.#state(tab)
  }

  #navigateOptions() {
    return { waitUntil: 'domcontentloaded', timeout: navigationTimeout }
  }

  #tabUrl(tab) {
    const url = tab.page.url()
    return (!url || url.startsWith('chrome-error:')) ? tab.requested ?? 'about:blank' : url
  }

  async #history(tab, localOnly = false) {
    if (tab.page.isClosed()) return { entries: [], currentIndex: -1 }
    const result = await tab.cdp.send('Page.getNavigationHistory').catch(() => null)
    if (!result) return { entries: [], currentIndex: -1 }
    const start = Math.max(0, result.entries.length - 200)
    const entries = []
    let currentIndex = -1
    for (let i = start; i < result.entries.length; i++) {
      const { url, title } = result.entries[i]
      if (localOnly && !localUrl(url)) continue
      if (i === result.currentIndex) currentIndex = entries.length
      entries.push({ url, title })
    }
    return { entries, currentIndex }
  }

  async #state(tab) {
    // A page showing a dialog can't tell its title.
    const [title, history] = await Promise.all([
      tab.page.isClosed() || tab.error && tab.page.url().startsWith('chrome-error:') ? '' :
        tab.dialog ? tab.title ?? '' : tab.page.title().catch(() => ''),
      this.#history(tab),
    ])
    tab.title = title
    return {
      url: this.#tabUrl(tab),
      title,
      loading: tab.loading,
      canBack: history.currentIndex > 0,
      canForward: history.currentIndex >= 0 && history.currentIndex + 1 < history.entries.length,
      error: tab.error,
      inspecting: tab.view.inspecting,
    }
  }

  #changed(tab) {
    if (tab.stateTimer || this.#closing) return
    tab.stateTimer = setTimeout(async () => {
      tab.stateTimer = undefined
      if (this.#entries.get(tab.id) !== tab || this.#closing) return
      this.#publishState(tab, await this.#state(tab))
    }, 15)
  }

  #publishState(tab, next) {
    const serialized = JSON.stringify(next)
    if (this.#entries.get(tab.id) === tab && tab.lastState !== serialized && !this.#closing) {
      tab.lastState = serialized
      this.#emit(tab.id, 'state', next)
    }
    return next
  }

  async #navigation(tab, action, requested) {
    tab.loading = true
    tab.error = null
    tab.policyError = null
    tab.requested = requested ?? this.#tabUrl(tab)
    this.#changed(tab)
    const stayed = Promise.withResolvers()
    tab.stay = stayed.resolve
    try {
      const response = await tab.view.navigate(() => Promise.race([action(), stayed.promise]))
      if (response?.status() >= 400) tab.error = `HTTP ${response.status()}: ${response.statusText()}`.trimEnd()
    } catch (error) {
      // An address that serves a file downloads it and keeps the page.
      if (tab.policyError || !String(error.message).includes('Download is starting')) {
        tab.error = tab.policyError ?? String(error.message).split('\n')[0].slice(0, 500)
      }
    } finally {
      tab.loading = false
      this.#changed(tab)
    }
    // The command can be followed immediately by annotations for the new
    // document. Let the native surface leave its loading state first.
    return this.#publishState(tab, await this.#state(tab))
  }

  #dropDialog(tab) {
    if (!tab.dialog) return
    tab.dialog = null
    this.#emit(tab.id, 'dialog', null)
  }

  // Never queued: the queued request may be the one the dialog holds.
  async #answer(id, params) {
    const tab = this.#entries.get(id), dialog = tab?.dialog
    if (!dialog) throw new Error("The page isn't showing a dialog.")
    this.#dropDialog(tab)
    // Playwright waits out, or reports as failed, a navigation the page's beforeunload prompt refused.
    if (dialog.type() === 'beforeunload' && params.accept !== true) tab.stay?.()
    if (params.accept === true) await dialog.accept(typeof params.text === 'string' ? params.text : undefined)
    else await dialog.dismiss()
    return { ok: true }
  }

  async #close(tab) {
    this.#entries.delete(tab.id)
    clearTimeout(tab.stateTimer)
    tab.view.dispose()
    const abandoned = [...this.#popups].filter(([, popup]) => popup.opener === tab)
    await Promise.all([
      tab.dock?.close(),
      tab.page.close({ runBeforeUnload: false }).catch(() => {}),
      ...abandoned.map(([token]) => this.#discardPopup(token)),
    ])
  }

  async #restrict(tab, enabled) {
    if (tab.localOnly === enabled) return
    if (!enabled) {
      await tab.cdp.send('Fetch.disable')
      tab.localOnly = false
      return
    }
    if (!tab.guardInstalled) {
      const { frameTree } = await tab.cdp.send('Page.getFrameTree')
      tab.guardInstalled = true
      const mainFrame = frameTree.frame.id
      tab.cdp.on('Fetch.requestPaused', ({ requestId, request, frameId }) => {
        const blocked = frameId === mainFrame && !localUrl(request.url)
        if (blocked) {
          tab.policyError = localError
          tab.error = localError
          tab.loading = false
          this.#changed(tab)
        }
        const command = blocked ? 'Fetch.failRequest' : 'Fetch.continueRequest'
        const params = { requestId, ...(blocked ? { errorReason: 'BlockedByClient' } : {}) }
        void tab.cdp.send(command, params).catch(() => {})
      })
    }
    await tab.cdp.send('Fetch.enable', { patterns: [{ resourceType: 'Document', requestStage: 'Request' }] })
    tab.localOnly = true
  }

  #remember(id, settings) {
    this.#prepared.delete(id)
    this.#prepared.set(id, settings)
    if (this.#prepared.size > 200) this.#prepared.delete(this.#prepared.keys().next().value)
  }

  async #devtools(tab, method, params) {
    if (method === 'devtoolsClose') {
      await tab?.dock?.close()
      return null
    }
    if (!tab || !this.#visible.has(tab.id) || tab.page.isClosed() || !devToolsTarget(tab.page.url())) {
      throw new Error('Open a visible HTTP(S) preview to use Chromium DevTools.')
    }
    if (method === 'devtoolsOpen') {
      if (!tab.dock) {
        let dock
        const { width, height, scale } = params
        const viewport = [width, height].every(side => Number.isFinite(side) && side > 0) ? viewportSize(width, height) : undefined
        const initialScale = Number.isFinite(scale) ? deviceScale(scale) : tab.view.displayScale
        dock = await openDevTools({
          target: tab.page, profile: this.#profile, executablePath: this.#executable, viewport, scale: initialScale,
          launchScale: this.#launchScale,
          emit: (_event, data) => !this.#closing && this.#visible.has(tab.id) && tab.dock === dock &&
            this.#emit(tab.id, 'devtoolsFrame', data),
          onClose: () => {
            if (!dock || tab.dock !== dock) return
            tab.dock = undefined
            if (!this.#closing) this.#emit(tab.id, 'devtools', { open: false })
          },
          onInspect: enabled => {
            if (enabled && tab.view.inspecting) {
              tab.view.inspect(false)
              this.#changed(tab)
            }
          },
        })
        if (this.#closing || this.#entries.get(tab.id) !== tab || tab.page.isClosed() ||
            dock.page.isClosed() || !devToolsTarget(tab.page.url())) {
          await dock.close()
          throw new Error('Open a visible HTTP(S) preview to use Chromium DevTools.')
        }
        tab.dock = dock
        this.#emit(tab.id, 'devtools', { open: true })
        // A selection change during startup keeps the new dock with its owner.
        dock.view.visibility(this.#visible.has(tab.id))
      }
      return { surfaceId: `${tab.id}:devtools` }
    }
    const dock = tab.dock
    if (!dock) return null // Queued native input does not reopen a closed dock.
    switch (method) {
      case 'devtoolsInspect': await dock.inspect(params.enabled); return null
      case 'devtoolsResize': return dock.view.resize(params.width, params.height, params.scale)
      case 'devtoolsPointer': return dock.view.pointer(params)
      case 'devtoolsKey': return dock.view.key(params)
      case 'devtoolsText': return dock.view.text(params.text)
      case 'devtoolsClipboard': return dock.view.clipboard(params)
    }
  }

  #runDock(id, owner, method, params) {
    if (this.#closing) throw new Error('The browser helper is closing.')
    if (params.localOnly === true || params.localStartup === true) throw new Error(localError)
    return this.#devtools(this.#entries.get(id) === owner ? owner : undefined, method, params)
  }

  async #run(id, method, params) {
    if (this.#closing) throw new Error('The browser helper is closing.')
    const existing = this.#entries.get(id)
    const settings = this.#prepared.get(id)
    const local = params.localOnly === true
    const startup = params.localStartup === true
    // Kavex sets this flag only for the matching terminal's own open. Keep
    // page access independent from presentation and frame capture.
    const available = () => this.#visible.has(id) || params._ownerOpen === true
    if (local && (!localMethods.has(method) || !existing || !available() || !localUrl(this.#tabUrl(existing)))) {
      throw new Error(localError)
    }
    // Annotation data is visual state of an already open human preview.
    if (method === 'annotations') {
      if (!existing || !this.#visible.has(id) || existing.loading || existing.error) return null
      return existing.view.annotations(params)
    }
    if (method === 'screenshot' && !local && params.selected !== undefined) {
      if (!existing || !this.#visible.has(id) || existing.loading || existing.error) {
        throw new Error('The selected elements are no longer available on this page.')
      }
      return existing.view.screenshotSelection(params)
    }
    const url = method === 'navigate' ? normalizeUrl(params.url) : undefined
    if (local && url !== undefined && !localUrl(url)) throw new Error(localError)
    if (startup && (method !== 'navigate' || local || !available() || !localUrl(url))) {
      throw new Error(localError)
    }
    if (method === 'close') {
      await this.#readSaved()
      const display = local ? (existing?.view.displayOptions() ?? settings) : undefined
      if (existing) await this.#close(existing)
      if (!local) this.#visible.delete(id)
      this.#schemes.delete(id)
      this.#save(id, null)
      this.#remember(id, { ...display, closed: true })
      return null
    }
    if (!existing && method === 'resize') {
      const viewport = viewportSize(params.width, params.height)
      this.#remember(id, { ...settings, viewport, scale: deviceScale(params.scale ?? settings?.scale) })
      return viewport
    }
    if (method === 'emulation') {
      const emulation = emulationSettings(params)
      if (existing && !existing.page.isClosed()) await existing.view.emulate(emulation)
      else this.#remember(id, { ...settings, emulation })
      this.#emit(id, 'emulation-state', emulation)
      return emulation
    }
    if (params.schemes) this.#schemes.set(id, params.schemes)
    if (method === 'appearance') {
      const colorScheme = ['light', 'dark'].includes(params.scheme) ? params.scheme : null
      if (existing && !existing.page.isClosed()) await existing.view.colorScheme(colorScheme)
      else this.#remember(id, { ...settings, colorScheme })
      return { scheme: colorScheme ?? 'system' }
    }
    if (settings?.closed && !['state', 'navigate', 'restart'].includes(method)) {
      throw new Error('This browser tab has closed. Open it again to continue.')
    }
    this.#prepared.delete(id)
    if (method === 'adopt') {
      if (existing) throw new Error('Open this page in a fresh Browser tab.')
      return this.#adopt(id, params.token, settings)
    }

    const restricted = local || startup
    const options = {
      ...existing?.view.displayOptions(),
      ...settings,
      localOnly: restricted,
    }
    if (method === 'restart') {
      const previousUrl = existing ? this.#tabUrl(existing) : undefined
      if (existing) await this.#close(existing)
      return this.#state(await this.#create(id, previousUrl, options))
    }
    const reusable = existing && !existing.page.isClosed() ? existing : null
    if (existing && !reusable) await this.#close(existing)
    const tab = reusable ?? await this.#create(id, url, options)
    if (restricted) await this.#restrict(tab, true)
    else if (tab.localOnly && manualNetworkActions.has(method) &&
      !(method === 'pointer' && ['move', 'leave', 'clear'].includes(params.kind))) {
      await this.#restrict(tab, false)
    }
    if (local && !available()) throw new Error(localError)
    if (!local && this.#visible.has(id) &&
        (method === 'pointer' && ['down', 'click'].includes(params.kind) && params.button !== 'right' ||
         method === 'key' && ['down', 'press'].includes(params.kind))) {
      const background = params.button === 'middle' || (Array.isArray(params.modifiers) &&
        params.modifiers.some(modifier => modifier === 'control' || modifier === 'meta'))
      tab.popupGesture = { activate: !background, deadline: Date.now() + popupTimeout }
    }
    switch (method) {
      case 'state': return this.#state(tab)
      case 'navigate':
        return reusable ? this.#navigation(tab, () => tab.page.goto(url, this.#navigateOptions()), url) : this.#state(tab)
      case 'back':
      case 'forward': {
        if (local) {
          const { entries, currentIndex } = await this.#history(tab)
          const next = entries[currentIndex + (method === 'back' ? -1 : 1)]
          if (!available() || next && !localUrl(next.url)) throw new Error(localError)
        }
        return this.#navigation(tab, () => method === 'back' ?
          tab.page.goBack(this.#navigateOptions()) : tab.page.goForward(this.#navigateOptions()))
      }
      case 'reload': return this.#navigation(tab, () => params.ignoreCache !== true
        ? tab.page.reload(this.#navigateOptions())
        : Promise.all([tab.page.waitForNavigation(this.#navigateOptions()), tab.cdp.send('Page.reload', { ignoreCache: true })])
          .then(([response]) => response))
      case 'history': return this.#history(tab, local)
      case 'stop':
        await tab.cdp.send('Page.stopLoading')
        tab.loading = false
        this.#changed(tab)
        return this.#state(tab)
      case 'resize': return tab.view.resize(params.width, params.height, params.scale)
      case 'pointer': return tab.view.pointer(params)
      case 'key': return tab.view.key(params)
      case 'text': return tab.view.text(params.text)
      case 'clipboard': return tab.view.clipboard(params)
      case 'inspect': {
        if (typeof params.enabled !== 'boolean') throw new Error('Inspection mode requires an enabled flag.')
        tab.view.inspect(params.enabled)
        // The native cursor and event gate must know the mode before the
        // next queued hover, even when Chromium's pixels haven't changed.
        return this.#publishState(tab, await this.#state(tab))
      }
      case 'pick': return tab.view.pick(params.x, params.y)
      case 'screenshot': return tab.view.screenshot(params.rect)
      case 'snapshot': return tab.view.snapshot()
      case 'script': {
        const timeout = Number.isFinite(params.timeout) ? params.timeout : undefined
        const { result, exceptionDetails } = await tab.cdp.send('Runtime.evaluate', { expression: String(params.expression ?? ''), returnByValue: true, timeout })
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text ?? 'The page script failed.')
        return result.value
      }
      case 'console': return tab.view.console().filter(entry => !local || localUrl(entry.url))
      case 'network': return tab.view.network().filter(entry => !local || localUrl(entry.url))
    }
  }

  #enqueue(queues, id, entry) {
    let state = queues.get(id)
    if (!state) {
      state = { running: null, items: [], tail: Promise.resolve() }
      queues.set(id, state)
    }
    const last = state.items.at(-1)
    const coalesced = entry.method ? coalesceQueued(last, entry.method, entry.params) : null
    if (coalesced) {
      last.releaseInput?.()
      last.releaseInput = undefined
      last.resolve(coalesced.supersededResult)
      last.params = coalesced.merged
      last.promise = entry.promise
      last.execute = entry.execute
      last.resolve = entry.resolve
      last.reject = entry.reject
      last.releaseInput = entry.releaseInput
      state.tail = entry.promise.catch(() => {})
      return state.tail
    }
    state.items.push(entry)
    const done = entry.promise.catch(() => {})
    state.tail = done
    if (!state.running) {
      const drain = (async () => {
        while (state.items.length) {
          const item = state.items.shift()
          try {
            item.resolve(await item.execute(item.params))
          } catch (error) {
            item.reject(error)
          } finally {
            item.releaseInput?.()
            item.releaseInput = undefined
          }
        }
        state.running = null
        if (queues.get(id) === state) queues.delete(id)
      })()
      state.running = drain
    }
    return done
  }

  request(id, method, params) {
    if (id.endsWith(':devtools')) throw new Error('A DevTools surface is not a browser tab.')
    if (!knownMethods.has(method)) throw new Error(`Unknown browser method: ${method}`)
    if (method === 'visibility') {
      if (this.#closing) throw new Error('The browser helper is closing.')
      if (params.localOnly === true) throw new Error(localError)
      // Selection must take effect even while a navigation or page launch is
      // queued. Retained background tabs don't stream.
      const shown = params.visible === true
      if (shown) this.#visible.add(id)
      else this.#visible.delete(id)
      this.#entries.get(id)?.view.visibility(shown)
      this.#entries.get(id)?.dock?.view.visibility(shown)
      return Promise.resolve(null)
    }
    if (method === 'dialog') return this.#answer(id, params)
    // An open dialog can hold the request at the head of the queue; these don't need the page.
    if (dialogReads.has(method) && this.#entries.get(id)?.dialog) return this.#run(id, method, params)
    // A page script can run until its timeout, so like stop it never waits in or holds the queue.
    if ((method === 'stop' || method === 'script') && this.#entries.has(id)) return this.#run(id, method, params)
    if (method === 'clearData') {
      if (params.localOnly === true) return Promise.reject(new Error(localError))
      return this.#clearData(params.data === 'cache')
    }
    if (method === 'saveDownload') {
      if (params.localOnly === true) return Promise.reject(new Error(localError))
      return this.#saveDownload(params)
    }
    const dock = devToolsMethods.has(method)
    const queues = dock ? this.#dockQueues : this.#queues
    const tab = this.#entries.get(id)
    const inputView = dockInput.has(method) ? tab?.dock?.view : previewInput.has(method) ? tab?.view : undefined
    const releaseInput = inputView?.queueInput(method, params)
    // Establish the owner after earlier preview requests, but don't put the
    // expensive frontend attach on the preview input's serial queue.
    const previewSnapshot = dock ? (this.#queues.get(id)?.tail ?? Promise.resolve()).then(() => this.#entries.get(id)) : null
    const { promise, resolve, reject } = Promise.withResolvers()
    this.#enqueue(queues, id, {
      method, params, promise, resolve, reject, releaseInput,
      execute: dock
        ? async currentParams => this.#runDock(id, await previewSnapshot, method, currentParams)
        : currentParams => this.#run(id, method, currentParams),
    })
    // Closing a live dock or toggling its picker changes how Chromium handles
    // preview clicks. Preserve that order without gating input on cold opens.
    const changesPreviewInput = (method === 'devtoolsClose' || method === 'devtoolsInspect') && tab?.dock
    if (changesPreviewInput) {
      const barrier = Promise.withResolvers()
      this.#enqueue(this.#queues, id, {
        method: null, params: {}, promise: barrier.promise, resolve: barrier.resolve, reject: barrier.reject,
        execute: () => promise.catch(() => {}),
      })
    }
    return promise
  }

  // Kavex names the file in the person's Downloads folder; no path cancels the download.
  async #saveDownload({ key, path }) {
    const entry = this.#downloads.get(key)
    this.#downloads.delete(key)
    if (!entry) return null
    const { id, download } = entry
    if (typeof path !== 'string' || !path) {
      await download.cancel().catch(() => {})
      return null
    }
    download.saveAs(path).then(
      () => this.#emit(id, 'download', { phase: 'done', key }),
      async error => this.#emit(id, 'download', {
        phase: 'failed', key, error: await download.failure().catch(() => null) ?? error.message,
      }))
    return null
  }

  // The profile is shared by every tab. Chromium clears storage one origin at a time and can't
  // list them, so site storage is cleared for the open pages; cookies and cache for every site.
  async #clearData(cache) {
    const context = await this.#start()
    const tabs = [...this.#entries.values()].filter(tab => !tab.page.isClosed())
    const cdp = tabs[0]?.cdp
    if (!cdp) throw new Error('Open a page in Browser first.')
    if (cache) {
      await cdp.send('Network.clearBrowserCache')
      return { ok: true }
    }
    await context.clearCookies()
    const origins = new Set(tabs.map(tab => {
      try { return new URL(this.#tabUrl(tab)).origin } catch { return 'null' }
    }).filter(origin => /^https?:/.test(origin)))
    for (const origin of origins) await cdp.send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' })
    return { ok: true, openPagesOnly: true }
  }

  async dispose() {
    this.#closing = true
    for (const tab of this.#entries.values()) { clearTimeout(tab.stateTimer); tab.view.dispose() }
    await Promise.allSettled([...this.#entries.values()].map(tab => tab.dock?.close()))
    for (const token of this.#popups.keys()) await this.#discardPopup(token)
    const context = this.#context ?? await this.#starting?.catch(() => undefined)
    if (context) await context.close()
    await Promise.allSettled([
      ...[...this.#queues.values()].map(state => state.running),
      ...[...this.#dockQueues.values()].map(state => state.running),
    ])
    await this.#writing
    this.#entries.clear()
    this.#visible.clear()
  }
}
