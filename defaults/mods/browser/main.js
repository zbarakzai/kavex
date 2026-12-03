import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { BrowserSurface, browserActivate, browserRelease, browserRequest, browserNextEvent, browserFocus, browserRegion, agents, focused, spaces, window, layout, props, shared, run, theme, notify } from "herdr";
import { addressFor, cleanText, eligibleRecipients, errorHint, evidenceRect, filingScreenshot, makePin, makeRegionPin, MAX_PINS, noteMessage, withFilingScreenshot } from "./state.js";
import { noteAnchor } from "./note-anchor.js";
import { insertChip, readComment, removeChip, seedComment } from "./note-runs.js";
import { submitBrowserNotes } from "./delivery.js";

const EMPTY = { url: "", title: "", loading: false, canBack: false, canForward: false, error: null, inspecting: false };
const ICONS = "mods/workspace-chrome/icons/heroicons/";
const ADDRESS = "browser.last-address";
const QUEUE = "browser.notes";
const BATCH_MODE = "browser.batch-edits";
const DESIGN = { surface: "#142531", accent: "#3697df", accent_foreground: "#ffffff", foreground: "#b4d5ef", hover: "#244256", dim: "#7994a7" };
const CHROME = { tabs: "#141414", surface: "#191919", raised: "#262626", border: "#2c2c2c",
  foreground: "#e9e9e9", address: "#a6a6a6", muted: "#aaaaaa", dim: "#686868", hover: "#303030" };
const CHROME_ICONS = "mods/workspace-chrome/icons/";
const BROWSER_ICONS = "mods/browser/icons/";
const PHONE = { width: 390, height: 844 };
const MAX_ELEMENTS = 12;
const evidenceFor = (pin) => pin.kind === "element" ? (Array.isArray(pin.elements) && pin.elements.length ? pin.elements : [pin]) : [];
const sameElement = (a, b) => a.selectionId && b.selectionId ? a.selectionId === b.selectionId
  : a.selector && b.selector ? a.selector === b.selector : a.tag === b.tag && JSON.stringify(a.rect) === JSON.stringify(b.rect);
const elementRefs = (elements) => elements.map(({ selector, selectionId }) => ({ selector, ...(selectionId ? { selectionId } : {}) }));
const selectionKey = (refs) => JSON.stringify(refs.map(ref => JSON.stringify(ref)).sort());
const noteBusy = (context) => context.sending || context.filing;
const findNode = (node, id) => node?.id === id ? node : (node?.children ?? []).reduce((found, child) => found ?? findNode(child, id), null);
const chipWidth = label => Math.min(104, Math.max(22, 12 + [...label].length * 6.5));
const NOTE_CONTEXT = "KavexBrowserNote";
const SEND_NOTE = "kavex-browser-send-note";
const space = () => spaces().find((item) => item.active)?.id ?? "";
const agentName = (agent) => cleanText(agent?.tab_name || agent?.program?.name || agent?.address, 44) || "agent";
const targetFor = (agent) => ({ address: agent.address, program: { name: agentName(agent) }, tab_name: agent.tab_name });
const pinLabel = (pin) => pin.kind === "region" ? "Screenshot region" : pin.selector || pin.tag;
const prettyError = (error) => cleanText(error?.message ?? String(error), 400) || "The browser didn't respond.";
const savedValue = (key) => {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
};
const saveValue = (key, value) => {
  try { localStorage.setItem(key, value); } catch {}
};
const makeTab = (id, lastAddress = "", saved = {}) => ({
  id, lastAddress, address: lastAddress, displayedAddress: lastAddress, editingAddress: false,
  started: false, ...saved, page: { ...EMPTY, ...saved.page }, commandId: 0, diagnosticId: 0, filingRevision: 0,
  // Browser session IDs may be reused after restart. Note scopes may not.
  noteScope: saved.noteScope ?? (Date.now().toString(36) + "-" + Math.random().toString(36).slice(2)),
  noteContexts: new Map(Object.entries(saved.noteTargets ?? {}).map(([space, target]) => [space, { target }])),
});

function readTabs() {
  try { return JSON.parse(sessionStorage.getItem("browser.tabs") || "null"); } catch { return null; }
}

function readQueue() {
  try {
    const data = JSON.parse(savedValue(QUEUE) || "{}");
    return new Map(Object.entries(data).filter(([, pins]) => Array.isArray(pins)));
  } catch { return new Map(); }
}

// A max height alone does not give a GPUI overflow viewport a measured height.
function scrollRows(id, count, rowHeight, maxHeight, gap = 0, padding = 0) {
  return v_flex().id(id).h(Math.min(maxHeight, padding + count * (rowHeight + gap)))
    .flex_none().overflow_y_scrollbar();
}

// GPUI bubbles from the frontmost children first. Let the editor, buttons,
// and scrollers handle input, then stop it before the page beneath the overlay.
function pageOverlay(el) {
  const stop = (_event, cx) => cx.stop_propagation();
  for (const button of ["left", "middle", "right"]) {
    el = el.on_mouse_down(button, stop).on_mouse_up(button, stop);
  }
  return el.on_scroll_wheel(stop);
}

const RECIPIENT_ROW = 24, RECIPIENT_GAP = 2, RECIPIENT_PADDING = 3, RECIPIENT_MAX = 110;

function activateButton(el, action, focusBackground) {
  return el.tab_index(0).focus(style => style.bg(focusBackground))
    .on_key_down((event, cx) => {
      if (event.key !== "enter" && event.key !== "space") return;
      if (event.modifiers?.control || event.modifiers?.alt || event.modifiers?.platform) return;
      cx.stop_propagation();
      action(cx);
    })
    .on_click((_event, cx) => action(cx));
}

function control(t, id, label, action, opts = {}) {
  const { icon, active = false, disabled = false } = opts;
  return h_flex().id(id).role("button").accessibility_label(label).h(27).min_w(27).px(icon ? 5 : 8).gap(5).flex_none()
    .items_center().justify_center().rounded(6).text_size(11.5).font_medium()
    .when(Boolean(icon), el => el.tooltip(label))
    .text_color(disabled ? t.dim : active ? t.accent_foreground : t.foreground)
    .when(active, (el) => el.bg(t.accent))
    .when(!disabled, el => activateButton(el.cursor_pointer().hover(s => active ? s.opacity(0.88) : s.bg(t.hover)), action,
      active ? DESIGN.surface : t.hover))
    .child(icon ? svg(ICONS + icon + ".svg").size(15) : label);
}

const chromeIcon = (name, size = 16) => svg(CHROME_ICONS + name + ".svg").size(size).flex_none();
const browserIcon = (name, size = 17) => svg(BROWSER_ICONS + name + ".svg").size(size).flex_none();

function chromeButton(id, label, glyph, action, { width = 30, active = false, disabled = false, focus } = {}) {
  return h_flex().id(id).role("button").accessibility_label(label).tooltip(label).size(width).flex_none().rounded(6)
    .items_center().justify_center().text_color(disabled ? CHROME.dim : active ? CHROME.foreground : CHROME.muted)
    .when(Boolean(focus), el => el.track_focus(focus))
    .when(active, el => el.bg(CHROME.raised))
    .when(!disabled, el => activateButton(el.cursor_pointer().hover(style => style.bg(CHROME.hover).text_color(CHROME.foreground)), action, CHROME.hover))
    .child(glyph);
}

export default class Browser extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.browserOptionsFocus = cx.focus_handle();
    this.browserMenuFocus = cx.focus_handle();
    const saved = readTabs();
    this.nextTabId = saved?.next ?? 0;
    this.tabs = saved?.tabs.map((tab) => makeTab(tab.id, tab.lastAddress, tab)) ?? [makeTab("preview", savedValue(ADDRESS))];
    this.tab = this.tabs.find((tab) => tab.id === saved?.active) ?? this.tabs[0];
    this.queue = readQueue();
    this.pendingPins = new Set();
    this.batchEdits = savedValue(BATCH_MODE) === "true";
    this.designAnchor = null;
    this.region = false;
    this.addressFocused = false;
    this.pinId = 0;
    this.addressInput = InputState.new({ value: this.tab.address, placeholder: "http://localhost:5173" });
    this.addressInput.on("change", (_e, cx) => {
      this.tab.address = this.addressInput.value();
      this.tab.editingAddress = this.tab.address !== this.tab.displayedAddress;
      this.saveTabs();
      cx.notify();
    });
    this.addressInput.on("submit", (_e, cx) => this.go(cx));
    this.addressInput.on("focus", (_e, cx) => { this.addressFocused = true; cx.notify(); });
    this.addressInput.on("blur", (_e, cx) => { this.addressFocused = false; cx.notify(); });
    // Match at the native textarea's Input depth so its ordinary Enter
    // binding does not insert a newline before sending. Shift+Enter stays native.
    cx.bind_keys?.([{ keystroke: "enter", action: SEND_NOTE, context: NOTE_CONTEXT + " > Input" }]);
    cx.timer.after(0, (cx) => this.start(cx));
  }

  get page() { return this.tab.page; }
  set page(page) { this.tab.page = page; }
  get lastAddress() { return this.tab.lastAddress; }
  get editingAddress() { return this.tab.editingAddress; }
  get started() { return this.tab.started; }
  get diagnostic() { return this.tab.diagnostic; }
  set diagnostic(kind) { this.tab.diagnostic = kind; }

  noteContext(tab = this.tab, id = space()) {
    if (!tab.noteContexts.has(id)) tab.noteContexts.set(id, {});
    return tab.noteContexts.get(id);
  }

  get draft() { return this.noteContext().draft ?? null; }
  get noteInput() { return this.draft?.input; }
  get sending() { return Boolean(noteBusy(this.noteContext())); }

  saveTabs() {
    const tabs = this.tabs.map(({ id, lastAddress, address, displayedAddress, editingAddress, started, page, noteScope, noteContexts }) =>
      ({ id, lastAddress, address, displayedAddress, editingAddress, started, page, noteScope,
        noteTargets: Object.fromEntries([...noteContexts].filter(([, context]) => context.target).map(([id, context]) => [id, context.target])) }));
    try { sessionStorage.setItem("browser.tabs", JSON.stringify({ next: this.nextTabId, active: this.tab.id, tabs })); } catch {}
  }

  start(cx) {
    if (this.watching) return;
    this.watching = true;
    browserActivate(this.tab.id);
    for (const tab of this.tabs) this.watch(tab, cx);
    const open = this.readOpen(cx);
    if (open === "navigate") return;
    if (this.started) this.restore(cx);
    else if (this.lastAddress) this.go(cx, this.lastAddress, false);
    else if (!open) this.focusAddress();
  }

  watch(tab, cx) {
    cx.spawn(async (cx) => {
      try {
        while (!tab.closed) {
          const event = await browserNextEvent(tab.id);
          if (!tab.closed) this.receive(event, cx, tab);
        }
      } catch (error) {
        if (!tab.closed && tab.started) {
          tab.page = { ...tab.page, error: prettyError(error), loading: false };
          cx.notify();
        }
      }
    });
  }

  addTab(cx, activate = true, opener) {
    const tab = makeTab(`tab-${++this.nextTabId}`);
    const id = space();
    if (opener) this.noteContext(tab, id).target = this.noteContext(opener, id).target;
    this.tabs.push(tab);
    this.watch(tab, cx);
    if (activate) this.selectTab(tab, cx);
    else this.saveTabs();
    return tab;
  }

  selectTab(tab, cx) {
    if (tab.closed || tab === this.tab) return;
    this.tab.filingRevision++;
    this.cancelRegion();
    this.designAnchor = null;
    this.captureError = null;
    this.tab = tab;
    browserActivate(tab.id);
    tab.annotations = undefined;
    this.restoreDesignAnchor(tab);
    this.syncAnnotations(cx, tab);
    this.addressInput.set_value(tab.address);
    saveValue(ADDRESS, tab.lastAddress);
    this.saveTabs();
    if (!tab.started) this.focusAddress();
    else cx.timer.after(0, () => { if (this.tab === tab) this.focusPreview(); });
    cx.notify();
  }

  closeTab(tab, cx) {
    const index = this.tabs.indexOf(tab);
    if (index < 0) return;
    this.tabs.splice(index, 1);
    if (tab === this.tab) {
      if (this.tabs.length) this.selectTab(this.tabs[Math.min(index, this.tabs.length - 1)], cx);
      else this.addTab(cx);
    }
    tab.closed = true;
    for (const context of tab.noteContexts.values()) {
      if (!noteBusy(context)) context.draft?.input.release?.();
    }
    browserRelease(tab.id);
    this.saveTabs();
    cx.notify();
  }

  readOpen(cx) {
    const open = shared("browser.open");
    if (open?.serial == null || String(open.serial) === this.openSerial) return false;
    this.openSerial = String(open.serial);
    // The window's request is transient. Consume it once even if the mod view
    // is recreated as the same panel is moved or the layout changes.
    try {
      if (sessionStorage.getItem("browser.open.serial") === this.openSerial) return false;
      sessionStorage.setItem("browser.open.serial", this.openSerial);
    } catch {}
    if (open.url) {
      this.go(cx, open.url, false, open.localStartup === true);
      return "navigate";
    }
    this.focusAddress();
    return "address";
  }

  restore(cx) {
    const tab = this.tab;
    tab.started = true;
    const id = ++tab.commandId;
    cx.spawn(async (cx) => {
      try {
        const state = await browserRequest(tab.id, "state");
        if (tab.closed || id !== tab.commandId) return;
        this.applyPage(state, tab);
        if ((!state?.url || state.url === "about:blank") && tab.lastAddress) this.navigateTab(tab, tab.lastAddress, cx);
      } catch (error) {
        if (tab.closed || id !== tab.commandId) return;
        tab.page = { ...tab.page, error: prettyError(error), loading: false };
      }
      this.saveTabs();
      cx.notify();
    });
  }

  displayAddress(text, tab = this.tab) {
    tab.displayedAddress = tab.address = text;
    tab.editingAddress = false;
    if (tab === this.tab && this.addressInput.value() !== text) this.addressInput.set_value(text);
  }

  focusAddress() {
    this.addressInput.focus();
    this.addressInput.set_selected_range({ start: 0, end: this.addressInput.value().length });
  }

  focusPreview() {
    if (this.started && !this.page.error) browserFocus(this.tab.id);
    else this.handle.focus();
  }

  go(cx, raw = this.addressInput.value(), moveFocus = true, localStartup = false) {
    if (!String(raw ?? "").trim()) return;
    let url;
    try { url = addressFor(raw); }
    catch (error) {
      this.page = { ...this.page, error: prettyError(error) };
      cx.notify();
      return;
    }
    const tab = this.tab;
    this.navigateTab(tab, url, cx, localStartup);
    // The first navigation mounts the surface. Focus it after that render
    // only for a person submitting the address, not for restore or CLI open.
    if (moveFocus) cx.timer.after(0, () => { if (this.tab === tab) this.focusPreview(); });
  }

  navigateTab(tab, url, cx, localStartup = false) {
    tab.lastAddress = url;
    if (tab === this.tab) saveValue(ADDRESS, url);
    this.displayAddress(url, tab);
    this.command("navigate", cx, localStartup ? { url, localStartup: true } : { url }, tab);
  }

  applyPage(details, tab = this.tab) {
    if (!details || typeof details.url !== "string") return;
    if (details.url !== tab.page.url || (details.loading && !tab.page.loading)
      || (!details.inspecting && tab.page.inspecting) || (details.error && !tab.page.error)) tab.filingRevision++;
    if (tab === this.tab && (details.url !== tab.page.url || !details.inspecting || details.loading)) this.cancelRegion();
    if (details.loading || details.url !== tab.page.url) tab.annotations = undefined;
    tab.page = { ...EMPTY, ...details };
    if (/^https?:\/\//i.test(details.url)) {
      tab.lastAddress = details.url;
      if (tab === this.tab) saveValue(ADDRESS, details.url);
    }
    if (!tab.editingAddress) this.displayAddress(details.url === "about:blank" ? "" : details.url, tab);
    if (this.designAnchor?.tab === tab && (!details.inspecting || details.loading || details.error || details.url !== this.designAnchor.url)) this.designAnchor = null;
    this.saveTabs();
  }

  receive(event, cx, tab = this.tab) {
    if (event?.event === "open") return this.readOpen(cx);
    if (event?.event === "popup" && typeof event.data?.token === "string") {
      const popup = this.addTab(cx, false, tab);
      if (event.data.activate === true && tab === this.tab) {
        popup.started = true;
        this.selectTab(popup, cx);
      }
      return this.command("adopt", cx, { token: event.data.token }, popup);
    }
    if (event?.event === "state") {
      this.applyPage(event.data, tab);
      if (tab === this.tab) {
        this.restoreDesignAnchor(tab);
        this.syncAnnotations(cx, tab);
      }
    }
    else if (tab !== this.tab) return;
    else if (event?.event === "escape") return this.key({ key: "escape", modifiers: {} }, cx);
    else if (event?.event === "shortcut") {
      if (event.data?.key === "l" && !this.page.inspecting) this.focusAddress();
      else if (event.data?.key === "r" && this.started) this.retry(cx);
      else if (event.data?.key === "design") this.toggleDesign(cx);
      else return;
    } else if (event?.event === "region") return this.captureRegion(event.data?.rect, cx, event.data?.implicit);
    else if (event?.event === "annotation-open" && this.page.inspecting) return this.editPin(event.data?.id, cx, true);
    else if (event?.event === "error") this.page = { ...this.page, error: prettyError(event.data?.error ?? event.data), loading: false };
    else if (event?.event === "selection") {
      const selection = event.data;
      if (selection?.kind === "clear") this.designAnchor = null;
      else if (selection?.kind === "anchor" && this.designAnchor?.tab === tab && this.draft) {
        if (!selection.element || this.draft.pin.kind === "region"
          || this.draft.elements.some(pin => sameElement(pin, { ...selection.element, selectionId: selection.id })))
          this.designAnchor.geometry = this.draft.geometry = selection;
      } else if (selection?.kind === "pick" && this.page.inspecting && !this.page.loading && !this.sending && !this.region && !this.capture) {
        if (selection.url && tab.page.url && selection.url !== tab.page.url) return;
        const pin = makePin(selection, selection.url || this.page.url || this.lastAddress, this.nextPinId());
        if (!pin) return;
        if (!this.draft) {
          this.editNote(pin, space(), false);
          this.setDesignAnchor(this.draft, selection);
        } else if (this.draft.pin.kind === "element" && this.draft.pin.url === pin.url) {
          this.pickIntoComment(selection, pin, this.draft);
        } else if (!this.designAnchor) this.clearDesignPick(cx, tab);
        this.syncAnnotations(cx);
      } else return;
    } else return;
    cx.notify();
  }

  command(method, cx, params, tab = this.tab) {
    tab.started = true;
    const id = ++tab.commandId;
    if (["navigate", "back", "forward", "reload", "restart", "adopt"].includes(method)) {
      tab.filingRevision++;
      tab.page = { ...tab.page, error: null, loading: true };
      tab.annotations = undefined;
      if (tab === this.tab) {
        if (this.draft) this.draft.geometry = null;
        this.designAnchor = null;
        this.cancelRegion();
      }
    }
    if (method === "inspect") {
      if (!params.enabled) tab.filingRevision++;
      tab.page.inspecting = params.enabled;
      if (!params.enabled && tab === this.tab) { this.designAnchor = null; this.cancelRegion(); }
    }
    this.saveTabs();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const next = await browserRequest(tab.id, method, params);
        if (tab.closed || id !== tab.commandId) return;
        if (typeof next?.url === "string") this.applyPage(next, tab);
        else if (method === "stop") tab.page.loading = false;
        if (tab === this.tab) {
          if (method === "inspect" && params.enabled && !this.draft) this.focusPreview();
          this.restoreDesignAnchor(tab);
          this.syncAnnotations(cx, tab);
        }
        if (method === "restart" && (!next?.url || next.url === "about:blank") && tab.lastAddress) this.navigateTab(tab, tab.lastAddress, cx);
      } catch (error) {
        if (tab.closed || id !== tab.commandId) return;
        if (method === "inspect") tab.page.inspecting = !params.enabled;
        tab.page = { ...tab.page, error: prettyError(error), loading: false };
      }
      this.saveTabs();
      cx.notify();
    });
  }

  toggleDesign(cx) {
    if (this.page.url && !this.page.loading && !this.page.error) {
      const context = this.noteContext();
      if (context.menu === "browser") { context.menu = null; context.picker = false; }
      this.command("inspect", cx, { enabled: !this.page.inspecting });
    }
  }

  retry(cx) {
    if (this.editingAddress) this.go(cx, this.addressInput.value(), false);
    else if (!this.page.url || this.page.url === "about:blank") this.go(cx, this.lastAddress, false);
    else this.command("reload", cx);
  }

  close(cx) {
    this.cancelRegion();
    this.handle.focus();
    const p = props();
    if (p?.overlay) run("overlay.close", { id: p.overlay });
    else if (p?.pane) run("pane.close", { pane: p.pane });
    else if (p?.browserTab) run("tab.close");
    else run("layout.hide", { id: "panel" });
    cx.notify();
  }

  setDesignAnchor(draft, geometry) {
    if (!draft) return;
    draft.geometry = geometry;
    const tab = this.tab;
    this.designAnchor = { tab, url: draft.pin.url, pin: draft.pin.id, space: draft.space, geometry };
  }

  pickIntoComment(selection, pin, draft) {
    const { input, evidence } = draft;
    const { elements, note } = readComment(input.content(), evidence);
    const alt = selection.modifiers?.alt ?? selection.alt ?? false;
    const shift = selection.modifiers?.shift ?? selection.shift ?? selection.additive ?? false;
    const current = elements.find(item => sameElement(item, pin));
    if (!alt && !shift && !note) {
      const only = current ?? pin;
      evidence.set(only.id, only);
      seedComment(input, { note: "", commentRich: [{ type: "element", elementId: only.id }] }, evidence);
    } else if (current && !alt && elements.length > 1) removeChip(input, current.id);
    else if (!current && elements.length < MAX_ELEMENTS) {
      evidence.set(pin.id, pin);
      insertChip(input, pin);
    }
    const selected = draft.elements;
    this.setDesignAnchor(draft, { ...selection, element: selected.find(item => sameElement(item, pin)) ?? selected.at(-1) });
    input.focus();
  }

  restoreDesignAnchor(tab) {
    const draft = this.draft;
    if (tab.page.inspecting && !tab.page.loading && !tab.page.error && draft?.geometry && draft.pin.url === tab.page.url)
      this.setDesignAnchor(draft, draft.geometry);
  }

  viewportForNote() {
    const surface = this.previewSize;
    return surface && { width: Math.min(1600, Math.round(surface.width)), height: Math.min(1000, Math.round(surface.height)) };
  }

  paintedPins(tab, id) {
    const notes = this.pins(id, tab).filter(pin => pin.url === tab.page.url);
    const used = new Set(notes.map(pin => pin.number).filter(Number.isSafeInteger));
    let fallback = 0;
    return notes.map(pin => {
      let number = pin.number;
      if (!Number.isSafeInteger(number) || number < 1) {
        do { number = ++fallback; } while (used.has(number));
        used.add(number);
      }
      const first = evidenceFor(pin)[0] ?? pin;
      return { id: pin.id, number, ...(pin.kind === "element" ? { selector: first.selector || "",
        ...(first.selectionId ? { selectionId: first.selectionId } : {}) } : {}),
        rect: first.rect ?? null, kind: pin.kind };
    });
  }

  syncAnnotations(cx, tab = this.tab) {
    const url = tab.page.url, draft = this.draft, id = space();
    if (tab !== this.tab || tab.closed || !url) return;
    const showing = tab.page.inspecting && !tab.page.loading && !tab.page.error;
    if (!showing && !tab.annotations) return;
    const pins = showing ? this.paintedPins(tab, id) : [];
    const selected = showing && draft?.pin.url === url
      ? (draft.pin.kind === "region" ? [draft.pin] : draft.elements).map(pin => ({ selector: pin.selector || "", rect: pin.rect ?? null,
        ...(pin.selectionId ? { selectionId: pin.selectionId } : {}) })) : [];
    const payload = { url, pins, selected }, key = JSON.stringify(payload);
    if (key === tab.annotations) return;
    tab.annotations = key;
    cx.spawn(async () => {
      try { await browserRequest(tab.id, "annotations", payload); }
      catch { if (tab.annotations === key) tab.annotations = undefined; }
    });
  }

  storedPins(id) { return this.queue.get(id) ?? []; }

  pins(id = space(), tab = this.tab) {
    // A saved note with no live owner can be recovered, never sent by default.
    return this.storedPins(id).filter((pin) => pin.delivery?.tab === tab.noteScope
      || (!this.pendingPins.has(pin) && !this.tabs.some((item) => item.noteScope === pin.delivery?.tab)));
  }

  pinMatches(pin, tab, target) {
    return Boolean(target && pin.delivery?.tab === tab.noteScope && pin.delivery.target?.address === target.address);
  }

  nextPinId() { return Date.now().toString(36) + "-" + (++this.pinId); }

  cancelRegion() {
    this.capture = null;
    if (!this.region) return;
    this.region = false;
    browserRegion(this.tab.id, false);
  }

  toggleRegion(cx) {
    if (this.region) this.cancelRegion();
    else if (!this.draft && !this.capture && !this.sending && this.page.inspecting && !this.page.loading) {
      this.captureError = null;
      this.region = true;
      browserRegion(this.tab.id, true);
      this.focusPreview();
    }
    cx.notify();
  }

  captureRegion(area, cx, implicit = false) {
    if (!this.region && !(implicit && this.page.inspecting && !this.page.loading && !this.capture)) return;
    this.cancelRegion();
    const rect = evidenceRect(area);
    if (!rect || this.draft || this.sending) { cx.notify(); return; }
    const capture = this.capture = { space: space(), url: this.page.url, pin: this.nextPinId() };
    const tab = this.tab;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let screenshot;
        try { screenshot = await browserRequest(tab.id, "screenshot", { rect }); } catch {}
        if (capture !== this.capture || tab !== this.tab || space() !== capture.space) return;
        const pin = makeRegionPin(rect, screenshot, capture.url, capture.pin);
        if (!pin) return;
        this.editNote(pin, capture.space, false);
        this.setDesignAnchor(this.draft, { element: pin, viewport: this.viewportForNote() });
        this.syncAnnotations(cx);
      } catch (error) {
        if (capture === this.capture) this.captureError = prettyError(error);
      } finally {
        if (capture === this.capture) { this.capture = null; cx.notify(); }
      }
    });
  }

  editNote(pin, id, editing) {
    const tab = this.tab, context = this.noteContext(tab, id);
    context.reviewing = false;
    context.picker = false;
    context.menu = null;
    context.feedback = null;
    const input = TextareaState.new({ placeholder: "Describe the change", rows: 1 });
    const evidence = new Map(evidenceFor(pin).map(item => [item.id, item]));
    const draft = context.draft = { pin, space: id, editing, input, evidence,
      get elements() { return readComment(input.content(), evidence).elements; } };
    seedComment(input, pin, evidence);
    input.on("change", (_e, cx) => {
      if (this.tab === tab && this.draft === draft) {
        if (pin.kind === "element" && !draft.elements.length) {
          draft.geometry = null;
          this.designAnchor = null;
        }
        this.syncAnnotations(cx);
      }
      cx.notify();
    });
    input.on("submit", (e, cx) => {
      if (e.secondary && !e.shift && tab === this.tab && this.draft === draft) this.savePin(cx);
    });
    input.focus();
  }

  editPin(id, cx, fromPage = false) {
    const target = this.pins().find(pin => pin.id === id);
    if (!target || (fromPage && target.url !== this.page.url) || this.region || this.capture || this.sending) return;
    const previous = this.draft;
    if (previous) {
      if (!fromPage || previous.editing || readComment(previous.input.content(), previous.evidence).note) return;
      previous.input.release?.();
    }
    this.editNote(target, space(), true);
    if (target.url === this.page.url) {
      const element = evidenceFor(target)[0] ?? target;
      this.setDesignAnchor(this.draft, { element, viewport: this.viewportForNote() });
    }
    this.syncAnnotations(cx);
    cx.notify();
  }

  writePins(id, pins) {
    if (pins.length) this.queue.set(id, pins);
    else this.queue.delete(id);
    saveValue(QUEUE, JSON.stringify(Object.fromEntries(this.queue)));
  }

  draftPin(content = this.noteInput.content()) {
    const { pin, evidence } = this.draft;
    const { runs, elements, note } = readComment(content, evidence);
    const normalized = elements.map(({ elements: _elements, delivery: _delivery, number: _number, note: _note,
      commentRich: _commentRich, ...element }) => element);
    if (pin.kind !== "element") return { ...pin, note };
    return { ...pin, ...normalized[0], id: pin.id, note, commentRich: runs, elements: normalized };
  }

  prepareFiling(tab, id, draft, note) {
    if (note.kind !== "element") return { note };
    const selected = elementRefs(note.elements), key = selectionKey(selected);
    const filed = (image) => withFilingScreenshot(note, image);
    if (draft.editing && key === selectionKey(elementRefs(evidenceFor(draft.pin)))) {
      return { note: filed(filingScreenshot(draft.pin)) };
    }
    const { filingRevision } = tab, { url } = note;
    const current = () => this.tab === tab && !tab.closed && space() === id && tab.filingRevision === filingRevision
      && tab.page.url === url && tab.page.inspecting && !tab.page.loading && !tab.page.error;
    if (!/^https?:\/\//i.test(url) || !current() || selected.some(ref => !ref.selector)) return { note: filed(null) };
    // A transport retry of the same filed selection keeps its attachment and dispatch fingerprint.
    const previous = draft.filingCapture;
    if (previous?.key === key && previous.current()) return { note: filed(previous.image) };
    const pending = (async () => {
      let image = null;
      try { image = await browserRequest(tab.id, "screenshot", { url, selected }); } catch {}
      if (!current()) return filed(null);
      draft.filingCapture = { key, current, image };
      return filed(image);
    })();
    return { pending, current };
  }

  cancelNote(cx) {
    if (this.sending) return;
    this.clearDesignPick(cx);
    const context = this.noteContext();
    context.draft?.input.release?.();
    context.draft = null;
    context.menu = null;
    this.syncAnnotations(cx);
    this.focusPreview();
    cx.notify();
  }

  clearDesignPick(cx, tab = this.designAnchor?.tab) {
    this.designAnchor = null;
    if (tab && !tab.closed) cx.spawn(async () => {
      try { await browserRequest(tab.id, "pointer", { kind: "clear", x: 0, y: 0 }); } catch {}
    });
  }

  savePin(cx) {
    if (this.draft?.space !== space() || this.sending) return;
    const tab = this.tab, draft = this.draft, context = this.noteContext();
    const { pin, space: id, editing } = draft, pins = this.storedPins(id);
    if (editing ? !pins.includes(pin) : pins.length >= MAX_PINS) return;
    const content = draft.input.content(), note = this.draftPin(content), snapshot = JSON.stringify(content);
    if (pin.kind === "element" && !note.elements.length) return;
    if (!editing) {
      const target = this.recipient();
      if (target && !context.target) context.target = targetFor(target);
      note.delivery = { tab: tab.noteScope, target: context.target ?? null };
    }
    const commit = (filed, cx) => {
      const saved = this.storedPins(id);
      if (editing ? !saved.includes(pin) : saved.length >= MAX_PINS) {
        context.feedback = { error: true, text: editing ? "That saved note is no longer queued." : "The note queue is full." };
        return;
      }
      if (!editing) filed = { ...filed, number: Math.max(0, ...this.paintableNumbers(note.url, id)) + 1 };
      this.writePins(id, editing ? saved.map(item => item === pin ? filed : item) : [...saved, filed]);
      this.saveTabs();
      if (context.draft !== draft) return;
      if (!tab.closed && JSON.stringify(draft.input.content()) !== snapshot) {
        draft.pin = filed;
        draft.editing = true;
        context.feedback = { text: "Note queued. Your newer edit is still a draft." };
      } else if (tab === this.tab && space() === id) this.cancelNote(cx);
      else {
        draft.input.release?.();
        context.draft = null;
        context.menu = null;
      }
    };
    const filing = this.prepareFiling(tab, id, draft, note);
    if (!filing.pending) return commit(filing.note, cx);
    context.filing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const filed = await filing.pending;
        context.filing = false;
        commit(filing.current() ? filed : withFilingScreenshot(note, null), cx);
      } finally {
        context.filing = false;
        if (tab.closed) context.draft?.input.release?.();
        if (tab === this.tab && space() === id) this.syncAnnotations(cx);
        cx.notify();
      }
    });
  }

  paintableNumbers(url, id) {
    const notes = this.storedPins(id).filter(pin => pin.url === url);
    return [notes.length, ...notes.map(pin => Number.isSafeInteger(pin.number) ? pin.number : 0)];
  }

  toggleBatch(cx) {
    this.batchEdits = !this.batchEdits;
    saveValue(BATCH_MODE, String(this.batchEdits));
    cx.notify();
  }

  submitNote(cx, tab, id, target, draft) {
    if (tab !== this.tab || id !== space() || draft !== this.draft || !readComment(draft.input.content(), draft.evidence).note) return;
    if (this.batchEdits) this.savePin(cx);
    else this.sendDraft(cx, tab, id, target, draft);
  }

  removePin(id, cx) {
    if (this.sending || this.draft?.pin.id === id) return;
    const current = space(), pin = this.pins().find((pin) => pin.id === id);
    if (!pin) return;
    this.writePins(current, this.storedPins(current).filter((item) => item !== pin));
    const context = this.noteContext();
    if (context.onlyPin === id) context.onlyPin = null;
    this.syncAnnotations(cx);
    cx.notify();
  }

  onlyPinId() { return this.noteContext().onlyPin ?? null; }

  selectPin(id, cx) {
    const context = this.noteContext();
    context.onlyPin = id;
    context.reviewing = false;
    cx.notify();
  }

  batch() {
    const id = this.onlyPinId(), pins = this.pins();
    return id ? pins.filter((pin) => pin.id === id) : pins;
  }

  copyDraft(cx, notes) {
    if (!notes.length) return;
    const note = notes[0];
    cx.write_to_clipboard(notes.length === 1 && note.kind === "element" && note.elements?.length === 0
      ? note.note : noteMessage(notes));
    notify({ title: "Draft copied. Nothing was sent.", level: "success" });
    cx.notify();
  }

  recipients() {
    const f = focused();
    const list = agents();
    const selected = f?.shown || f?.terminal || list.find((agent) => agent.focused)?.address;
    return eligibleRecipients(list, space(), selected);
  }

  recipient(all = this.recipients(), id = space(), tab = this.tab) {
    const context = this.noteContext(tab, id);
    return context.target ? all.find(item => item.address === context.target.address) ?? null : all[0] ?? null;
  }

  chooseRecipient(cx, tab, id, address) {
    if (tab !== this.tab || space() !== id || this.sending) return;
    const context = this.noteContext(tab, id);
    const agent = this.recipients().find((item) => item.address === address);
    if (agent) {
      context.target = targetFor(agent);
      context.feedback = null;
      this.saveTabs();
    }
    context.picker = false;
    cx.notify();
  }

  assignQueued(cx, tab, id, target, notes) {
    if (tab !== this.tab || space() !== id || this.sending || !target || !notes.length
      || this.recipient()?.address !== target.address || !notes.every((pin) => this.pins().includes(pin))) return;
    const delivery = { tab: tab.noteScope, target: targetFor(target) };
    this.writePins(id, this.storedPins(id).map((pin) => notes.includes(pin) ? { ...pin, delivery } : pin));
    this.saveTabs();
    this.syncAnnotations(cx);
    cx.notify();
  }

  sendDraft(cx, tab, id, target, draft) {
    if (tab !== this.tab || space() !== id || this.draft !== draft || this.noteContext(tab, id).picker) return;
    const content = draft.input.content(), note = this.draftPin(content);
    if (!note.note || (note.kind === "element" && !note.elements.length)) return;
    this.send(cx, tab, id, target, [note], draft.editing ? [draft.pin] : [], { draft, snapshot: JSON.stringify(content) });
  }

  send(cx, tab, id, target, notes, queued, compose) {
    if (tab !== this.tab || space() !== id || !target || !notes.length) return;
    const context = this.noteContext(tab, id);
    if (noteBusy(context) || context.picker) return;
    const picked = context.target;
    const recipient = this.recipients().find((agent) => agent.address === target.address);
    if (!recipient || (picked ? picked.address !== target.address : this.recipient()?.address !== target.address)) {
      const name = agentName(target);
      context.feedback = { error: true, text: `Note not sent to ${name}. Check the recipient and try again.` };
      cx.notify();
      return;
    }
    if (!queued.every((pin) => this.storedPins(id).includes(pin) && this.pinMatches(pin, tab, recipient))) return;
    const name = agentName(recipient);
    context.target = targetFor(recipient);
    context.sending = true;
    for (const pin of queued) this.pendingPins.add(pin);
    context.feedback = { text: `Sending to ${name}…` };
    this.saveTabs();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        if (compose) {
          const filing = this.prepareFiling(tab, id, compose.draft, notes[0]);
          const filed = filing.pending ? await filing.pending : filing.note;
          if (filing.current && !filing.current()) throw new Error("The preview changed before the note could be sent. The draft was kept.");
          notes = [filed];
        }
        await submitBrowserNotes(recipient, notes);
        if (queued.length) {
          const left = this.storedPins(id).filter((note) => !queued.includes(note));
          this.writePins(id, left);
          if (context.onlyPin && !left.some((note) => note.id === context.onlyPin)) context.onlyPin = null;
        }
        let newerEdit = false;
        if (compose && context.draft === compose.draft) {
          newerEdit = JSON.stringify(compose.draft.input.content()) !== compose.snapshot;
          if (!newerEdit && tab === this.tab && space() === id && this.designAnchor?.pin === compose.draft.pin.id) {
            this.clearDesignPick(cx);
          }
          if (newerEdit) context.draft.editing = false;
          else {
            context.draft.input.release?.();
            context.draft = null;
            if (tab === this.tab && space() === id) this.focusPreview();
          }
        }
        context.reviewing = false;
        const text = `${notes.length === 1 ? "Note" : `${notes.length} notes`} sent to ${name}.`;
        context.feedback = { text: newerEdit ? `${text} Your newer edit is still a draft.` : text };
        notify({ title: text, level: "success" });
      } catch (error) {
        context.feedback = { error: true, text: `Couldn't send to ${name}. ${prettyError(error)}` };
      } finally {
        for (const pin of queued) this.pendingPins.delete(pin);
        context.sending = false;
        if (tab.closed) context.draft?.input.release?.();
        if (tab === this.tab && space() === id) this.syncAnnotations(cx);
        cx.notify();
      }
    });
  }

  diagnose(kind, cx) {
    const tab = this.tab;
    tab.diagnostic = kind;
    tab.logs = [];
    tab.diagnosticError = null;
    cx.notify();
    const id = ++tab.diagnosticId;
    cx.spawn(async (cx) => {
      try {
        const data = await browserRequest(tab.id, kind);
        if (tab.closed || id !== tab.diagnosticId) return;
        tab.logs = Array.isArray(data) ? data.slice(-60).reverse() : [];
      } catch (error) {
        if (tab.closed || id !== tab.diagnosticId) return;
        tab.diagnosticError = prettyError(error);
      }
      cx.notify();
    });
  }

  key(e, cx) {
    const cmd = window()?.platform === "macos" ? e.modifiers?.platform : e.modifiers?.control;
    const shortcut = cmd && !e.modifiers?.shift && !e.modifiers?.alt;
    if (cmd && e.modifiers?.shift && !e.modifiers?.alt && e.key.toLowerCase() === "d") this.toggleDesign(cx);
    else if (shortcut && e.key === "l" && !this.page.inspecting) this.focusAddress();
    else if (shortcut && e.key === "r" && this.started) this.retry(cx);
    else if (e.key === "escape") {
      const context = this.noteContext();
      if (context.picker) {
        context.picker = false;
        if (context.menu === "browser") this.browserMenuFocus.focus();
      }
      else if (context.menu === "browser") this.dismissChromeMenu(cx);
      else if (context.menu) { context.menu = null; context.reviewing = false; }
      else if (this.diagnostic && this.page.inspecting) this.diagnostic = null;
      else if (this.addressFocused && !this.page.inspecting) { this.displayAddress(this.tab.displayedAddress); this.focusPreview(); }
      else if (this.draft) {
        cx.stop_propagation?.();
        return this.cancelNote(cx);
      } else if (this.region || this.capture) this.cancelRegion();
      else if (context.reviewing) context.reviewing = false;
      else if (this.page.inspecting) this.command("inspect", cx, { enabled: false });
      else if (this.diagnostic) this.diagnostic = null;
      else {
        const terminal = this.recipient()?.address ?? focused()?.terminal;
        if (terminal) run("pane.focus", { terminal });
        else this.handle.focus();
      }
    } else return;
    cx.stop_propagation?.();
    cx.notify();
  }

  get narrowChrome() { return (this.chromeWidth ?? 512) < 368; }

  tabStrip() {
    const host = props(), dock = !host?.pane && !host?.browserTab && !host?.overlay && findNode(layout(), "panel");
    const panelWidth = dock?.size?.px ?? 680, expanded = panelWidth >= 860;
    const tabWidth = this.narrowChrome ? 105 : 140;
    const expand = (cx) => {
      if (host?.pane) run("pane.zoom", { pane: host.pane });
      else if (dock) {
        if (!expanded) this.panelRestoreWidth = panelWidth;
        run("layout.resize", { id: dock.id, px: expanded ? this.panelRestoreWidth ?? 680 : 900 });
      }
      cx.notify();
    };
    return h_flex().id("browser-tabs").h(45).flex_none().min_w(0).gap(4).px(8).items_center()
      .bg(CHROME.tabs).border_b_1().border_color(CHROME.border)
      .child(h_flex().id("browser-tab-scroll").w(this.tabs.length * (tabWidth + 3) - 3).min_w(0).h_full().gap(3)
        .items_center().overflow_x_scroll()
        .children(this.tabs.map((tab) => {
          const title = cleanText(tab.page.title, 120) || tab.lastAddress || "Browser";
          const selected = tab === this.tab;
          return h_flex().w(tabWidth).h(32).flex_none().pr(3).items_center().rounded(8).overflow_hidden()
            .bg(selected ? CHROME.raised : CHROME.tabs).hover(style => style.bg(CHROME.raised))
            .child(h_flex().id("browser-tab-" + tab.id).role("button").accessibility_label(title).tooltip(title)
              .flex_1().min_w(0).h_full().gap(5).pl(9).items_center().text_size(13).font_medium()
              .text_color(selected ? CHROME.foreground : CHROME.muted).cursor_pointer()
              .on_click((_event, cx) => this.selectTab(tab, cx))
              .child(chromeIcon("heroicons/globe-alt", 15)).child(div().min_w(0).truncate().child(title)))
            .child(chromeButton("browser-tab-close-" + tab.id, "Close " + title, chromeIcon("heroicons/x-mark", 13),
              cx => this.closeTab(tab, cx), { width: 23 }));
        })))
      .child(chromeButton("browser-new-tab", "New tab", chromeIcon("heroicons/plus"), cx => this.addTab(cx)))
      .child(div().flex_1().min_w(0))
      .when(Boolean(dock || host?.pane), row => row.child(chromeButton("browser-expand", expanded ? "Restore browser panel width"
        : host?.pane ? "Toggle browser pane zoom" : "Expand browser panel", browserIcon(expanded ? "restore" : "expand"), expand)))
      .child(chromeButton("browser-close", "Close Browser", h_flex().w(13).h(10).rounded(2).border_1().items_center()
        .border_color(CHROME.muted).child(div().flex_1()).child(div().w(3).h_full().border_l_1().border_color(CHROME.muted)), cx => this.close(cx)));
  }

  toggleDevice(cx) {
    this.tab.devicePreview = !this.tab.devicePreview;
    this.dismissChromeMenu(cx);
  }

  toggleConsole(cx) {
    this.dismissChromeMenu(cx);
    if (this.diagnostic !== "console") this.diagnose("console", cx);
    else { this.diagnostic = null; cx.notify(); }
  }

  toggleBrowserMenu(cx) {
    const context = this.noteContext();
    if (context.menu === "browser") return this.dismissChromeMenu(cx);
    this.annotationMenu("browser", cx);
    cx.timer.after(0, () => {
      if (context === this.noteContext() && context.menu === "browser") this.browserMenuFocus.focus();
    });
  }

  dismissChromeMenu(cx) {
    const context = this.noteContext();
    const returnFocus = context.menu === "browser";
    context.menu = null;
    context.picker = false;
    context.reviewing = false;
    if (returnFocus) this.browserOptionsFocus.focus();
    cx.notify();
  }

  toolbar() {
    const narrow = this.narrowChrome, width = narrow ? 24 : 30;
    const button = (id, label, glyph, action, opts) => chromeButton(id, label, glyph, action, { width, ...opts });
    const designDisabled = !this.page.url || this.page.url === "about:blank" || this.page.loading || Boolean(this.page.error);
    const annotation = this.sendSplit((this.chromeWidth ?? 512) < 285) ?? (narrow
      ? button("browser-design-mode", "Design mode", browserIcon("pick"), cx => this.toggleDesign(cx), { disabled: designDisabled })
      : control(CHROME, "browser-design-mode", "Design mode", cx => this.toggleDesign(cx), { disabled: designDisabled }));
    return h_flex().id("browser-toolbar").h(43).flex_none().min_w(0).px(narrow ? 4 : 8).gap(narrow ? 2 : 4)
      .items_center().bg(CHROME.surface).border_b_1().border_color(CHROME.border)
      .child(button("browser-back", "Back", div().text_size(17).child("←"), cx => this.command("back", cx), { disabled: !this.page.canBack }))
      .child(button("browser-forward", "Forward", div().text_size(17).child("→"), cx => this.command("forward", cx), { disabled: !this.page.canForward }))
      .child(this.page.loading
        ? button("browser-stop", "Stop loading", chromeIcon("heroicons/x-mark"), cx => this.command("stop", cx))
        : button("browser-reload", "Reload", chromeIcon("heroicons/arrow-path"), cx => this.retry(cx), { disabled: !this.started }))
      .child(div().id("browser-address").flex_1().min_w(0).overflow_hidden()
        .child(Input.new(this.addressInput).accessibility_label("Web address").w_full().h(28).min_w(0)
          .px(narrow ? 3 : 8).rounded(5).bg(this.addressFocused ? CHROME.raised : CHROME.surface)
          .text_size(13).text_color(this.addressFocused ? CHROME.foreground : CHROME.address)))
      .child(annotation)
      .when(!narrow, el => el
        .child(div().w(1).h(27).flex_none().mx(4).bg(CHROME.border))
        .child(button("browser-device", this.tab.devicePreview ? "Return to desktop preview" : "Device preview", browserIcon("device"),
          cx => this.toggleDevice(cx), { active: this.tab.devicePreview, disabled: !this.started }))
        .child(button("browser-console", "Console", browserIcon("console"), cx => this.toggleConsole(cx),
          { active: this.diagnostic === "console", disabled: !this.started })))
      .child(button("browser-overflow", "Browser options", chromeIcon("heroicons/ellipsis-horizontal"),
        cx => this.toggleBrowserMenu(cx), { active: this.noteContext().menu === "browser", focus: this.browserOptionsFocus }));
  }

  annotationMenu(mode, cx) {
    const context = this.noteContext();
    context.menu = context.menu === mode ? null : mode;
    context.picker = false;
    context.reviewing = false;
    cx.notify();
  }

  sendSplit(narrow = false) {
    const tab = this.tab, id = space(), context = this.noteContext(tab, id);
    const target = this.recipient(), pending = this.batch();
    const eligible = pending.filter(pin => this.pinMatches(pin, tab, target));
    const count = eligible.length || pending.length;
    if (!count) return null;
    return h_flex().id("browser-send-split").h(24).flex_none().rounded(13).bg(DESIGN.accent).overflow_hidden()
        .child(h_flex().id("browser-send").role("button").accessibility_label("Send queued notes" + (target ? " to " + agentName(target) : ""))
          .tooltip("Send queued notes" + (target ? " to " + agentName(target) : ""))
          .h_full().items_center().gap(4).pl(4).pr(narrow ? 4 : 7).text_size(12).font_semibold().text_color("#ffffff")
          .child(div().id("browser-send-count").size(16).rounded_full().bg("#67b4ec").text_center().text_size(10).child(String(count)))
          .when(!narrow, el => el.child(context.sending ? "Sending" : "Send"))
          .when(eligible.length > 0 && !noteBusy(context) && !context.picker,
            button => activateButton(button.cursor_pointer().hover(style => style.bg("#2788d0")),
              cx => this.send(cx, tab, id, target, eligible, eligible), "#206da8")))
        .child(activateButton(h_flex().id("browser-annotation-queue").role("button").accessibility_label("Show pending annotations")
          .size(24).items_center().justify_center().border_l_1().border_color("#2788d0").cursor_pointer()
          .hover(style => style.bg("#2788d0")).tooltip("Show pending annotations")
          .text_color("#ffffff").child(svg(ICONS + "chevron-down.svg").size(12)),
          cx => this.annotationMenu("queue", cx), "#206da8"));
  }

  annotationHeader() {
    const send = this.sendSplit();
    return h_flex().id("browser-annotation-bar").h(42).px(10).gap(6).flex_none().min_w(0)
      .items_center().bg(DESIGN.surface).border_b_1().border_color(DESIGN.accent)
      .child(control(DESIGN, "browser-exit-design", "Exit Design Mode", cx => this.exitDesign(cx), { icon: "x-mark" }))
      .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(DESIGN.accent)
        .child(this.region ? "Drag a region · Esc to cancel" : this.capture ? "Capturing region…" : "Hold Space to use page · Esc to cancel"))
      .when(Boolean(send), el => el.child(send))
      .child(control(DESIGN, "browser-annotation-settings", "Annotation settings",
        cx => this.annotationMenu("settings", cx), { icon: "ellipsis-horizontal" }));
  }

  exitDesign(cx) {
    if (this.sending) return;
    if (this.draft) this.cancelNote(cx);
    const context = this.noteContext();
    context.menu = null;
    context.picker = false;
    context.reviewing = false;
    this.diagnostic = null;
    this.command("inspect", cx, { enabled: false });
  }

  batchToggle(t, draft) {
    return h_flex().id("browser-batch-edits").role("button").accessibility_label(this.batchEdits ? "Batch edits on" : "Batch edits off")
      .h(24).gap(6).items_center().flex_none().cursor_pointer()
      .on_click((_event, cx) => {
        this.toggleBatch(cx);
        if (draft && draft === this.draft) draft.input.focus();
      })
      .text_size(11).text_color(t.muted).child("Batch edits")
      .child(h_flex().w(25).h(14).p(2).rounded_full().items_center()
        .bg(this.batchEdits ? "#127acc" : "#505962")
        .when(this.batchEdits, el => el.justify_end())
        .child(div().size(10).rounded_full().bg("#ffffff")));
  }

  compactNote(t, draft, layout) {
    const tab = this.tab, id = space(), context = this.noteContext(tab, id);
    const all = this.recipients(), target = this.recipient(all);
    const full = !draft.editing && this.storedPins(id).length >= MAX_PINS;
    const canSend = target && !context.picker && (!draft.editing || this.pinMatches(draft.pin, tab, target));
    const ready = layout.hasText && layout.hasEvidence && !noteBusy(context) && (this.batchEdits ? !full : Boolean(canSend));
    const label = this.batchEdits ? (draft.editing ? "Save note" : "Add to stack")
      : target ? "Send note to " + agentName(target) : "Send note";
    const apply = cx => {
      if (ready) this.submitNote(cx, tab, id, target, draft);
    };
    return v_flex().size_full().flex_none().gap(3).p(6).bg("#272a2d")
      .child(h_flex().h(layout.field).min_w(0).gap(5).items_start()
        .when(draft.pin.kind === "region", row => row.child(div().flex_none().h(18).px(6).rounded(4).bg("#374653")
          .text_size(11).text_color("#a2cdf4").child("Region")))
        .child(v_flex().relative().flex_1().min_w(0).h(layout.field).key_context(NOTE_CONTEXT)
          .on_action(SEND_NOTE, (_e, cx) => { cx.stop_propagation(); apply(cx); })
          .child(Textarea.new(draft.input).accessibility_label("Describe the change").w_full().h(layout.field).px(2)
            .bg("#272a2d").text_color("#f1f4f7").text_size(13)
            .token(({ token, selected, line_height }) => {
              const alternate = layout.firstToken !== token.id;
              return h_flex().w(chipWidth(token.label) + 4).h(line_height).pr(4).items_center()
                .child(div().w(chipWidth(token.label)).h(18).px(5).rounded(4).truncate().text_size(11)
                  .bg(selected ? "#496481" : alternate ? "#3d3950" : "#374653")
                  .text_color(alternate ? "#c3affb" : "#a2cdf4").child(token.label));
            })
            .on_token_click(({ range }) => { draft.input.set_selected_range(range); draft.input.focus(); }))
          .when(Boolean(layout.placeholderLeft), el => el.child(div().absolute().left(layout.placeholderLeft).right(0).top(3)
            .truncate().text_size(13).text_color("#a9aeb3").child("Describe the change"))))
        .when(!layout.footer, row => row.child(control(t, "browser-note-options", "Note options",
          cx => this.annotationMenu("composer", cx), { icon: "cog-6-tooth" }))))
      .when(layout.footer, el => el.child(h_flex().h(24).items_center().gap(5)
        .child(this.batchToggle(t, draft))
        .child(div().flex_1().min_w(0).truncate().text_size(10).text_color(t.muted)
          .child(context.filing ? "Saving…" : context.sending ? "Sending…" : !layout.hasEvidence ? "Select an element" : this.batchEdits && full ? "Queue full" : !this.batchEdits && !canSend
            ? (target ? "Assign this note before sending" : "No local recipient") : ""))
        .child(control(t, "browser-note-options", "Note options", cx => this.annotationMenu("composer", cx), { icon: "cog-6-tooth" }))
        .child(h_flex().id(this.batchEdits ? "browser-note-add" : "browser-send-note")
          .role("button").accessibility_label(label).tooltip(label).size(23).rounded_full().flex_none().items_center().justify_center()
          .bg(ready ? "#f0f5fa" : "#454c53").text_color(ready ? "#19242b" : "#9ba9b5")
          .when(ready, el => el.cursor_pointer().hover(style => style.bg("#bcdfff")).on_click((_e, cx) => apply(cx)))
          .child(this.batchEdits ? svg(ICONS + (draft.editing ? "document-check" : "plus") + ".svg").size(14)
            : div().text_size(14).font_semibold().child("\u2191")))))
      .when(Boolean(layout.error), el => el.child(div().h(16).truncate().text_size(10).text_color("#ffaf9d")
        .tooltip(layout.error).child(layout.error)));
  }

  composeLayout(draft, context) {
    if (!draft) return null;
    const content = draft.input.content(), { note, elements } = readComment(content, draft.evidence);
    const hasText = Boolean(note), hasEvidence = draft.pin.kind === "region" || elements.length > 0;
    const footer = hasText || noteBusy(context);
    const field = 25 + 16 * Math.min(2, content.text.split("\n").length - 1);
    const firstToken = content.tokens[0]?.token.id;
    const placeholderLeft = !hasText && content.tokens.length === 1 ? chipWidth(content.tokens[0].token.label) + 9 : 0;
    const error = context.feedback?.error || context.feedback?.text?.includes("newer edit") ? context.feedback.text : null;
    return { hasText, hasEvidence, footer, field, firstToken, placeholderLeft, error,
      height: 14 + field + (footer ? 27 : 0) + (error ? 19 : 0) };
  }

  inspectorMenu(t, context) {
    const tab = this.tab, id = space(), draft = this.draft, pending = this.pins();
    const target = this.recipient(), all = this.recipients(), mode = context.menu;
    const current = () => tab === this.tab && id === space() && this.draft === draft;
    const pickerHeight = context.picker && all.length ? Math.min(RECIPIENT_MAX, 6 + all.length * (RECIPIENT_ROW + RECIPIENT_GAP)) + 3 : 0;
    const optionsBatch = !draft || !this.composeLayout(draft, context).footer;
    const menuHeight = mode === "queue" ? 101 + Math.min(112, 28 * pending.length) + (context.reviewing ? 112 : 0)
      : mode === "composer" ? 149 + (optionsBatch ? 29 : 0) : mode === "browser" ? (this.narrowChrome ? 244 : 179) : 245;
    const extra = (!target ? 36 : 0) + (this.captureError || context.feedback?.text ? 23 : 0);
    return pageOverlay(v_flex().id("browser-annotation-menu")).absolute().top(6).right(7).w(290).max_w("96%")
      .h(Math.min(Math.max(1, (this.bodyHeight || this.previewSize?.height || 410) - 12), menuHeight + pickerHeight + extra))
      .p(8).flex_none().gap(5).rounded(9).bg(t.surface).border_1().border_color(t.border).shadow_md().overflow_y_scrollbar()
      .when(mode === "browser", el => el.accessibility_label("Browser options").track_focus(this.browserMenuFocus).tab_index(0)
        .focus(style => style.border_color(DESIGN.accent)))
      .when(mode === "queue", el => el.child(this.notes(t)))
      .when(mode === "browser", el => el
        .child(control(t, "browser-inspect", "Design mode", cx => this.toggleDesign(cx),
          { disabled: !this.page.url || this.page.url === "about:blank" || this.page.loading || Boolean(this.page.error) }))
        .when(this.narrowChrome, el => el
          .child(control(t, "browser-device", this.tab.devicePreview ? "Return to desktop preview" : "Device preview",
            cx => this.toggleDevice(cx), { disabled: !this.started }))
          .child(control(t, "browser-console", "Console", cx => this.toggleConsole(cx), { disabled: !this.started })))
        .child(control(t, "browser-network", "Network", cx => {
          this.dismissChromeMenu(cx); this.diagnose("network", cx);
        }, { disabled: !this.started }))
        .child(control(t, "browser-restart", "Restart preview", cx => {
          this.dismissChromeMenu(cx); this.command("restart", cx);
        }, { disabled: !this.started })))
      .when(mode !== "queue", el => el
        .child(this.recipientRow(t, tab, id, all, target))
        .when(optionsBatch, row => row.child(this.batchToggle(t)))
        .when(Boolean(draft) && mode === "composer", el => el
          .child(control(t, "browser-copy-note", "Copy draft", cx => { if (current()) this.copyDraft(cx, [this.draftPin()]); }))
          .child(control(t, "browser-note-queue-menu", draft.editing ? "Save note" : "Queue note", cx => { if (current()) this.savePin(cx); },
            { disabled: noteBusy(context) || (draft.pin.kind === "element" && !draft.elements.length)
              || (!draft.editing && this.storedPins(id).length >= MAX_PINS) }))
          .child(control(t, "browser-note-discard", "Discard draft", cx => { if (current()) this.cancelNote(cx); }, { disabled: noteBusy(context) })))
        .when(mode === "settings", el => el
          .child(control(t, "browser-annotation-open-queue", "Show pending annotations", cx => this.annotationMenu("queue", cx), { disabled: !pending.length }))
          .child(control(t, "browser-region", this.region ? "Cancel region" : "Capture region", cx => {
            this.annotationMenu("settings", cx); this.toggleRegion(cx);
          }, { disabled: Boolean(draft || this.capture || this.sending) }))
          .child(control(t, "browser-design-console", "Console", cx => { this.annotationMenu("settings", cx); this.diagnose("console", cx); }))
          .child(control(t, "browser-design-network", "Network", cx => { this.annotationMenu("settings", cx); this.diagnose("network", cx); }))
          .child(control(t, "browser-design-reload", "Reload preview", cx => { this.annotationMenu("settings", cx); this.retry(cx); }))
          .child(control(t, "browser-design-restart", "Restart preview", cx => { this.annotationMenu("settings", cx); this.command("restart", cx); }))))
      .when(Boolean(this.captureError || context.feedback?.text), el => el.child(div().flex_none().text_size(11)
        .text_color(t.blocked).child(this.captureError || context.feedback.text)));
  }

  recipientRow(t, tab, id, all, target) {
    const context = this.noteContext(tab, id), picked = context.target, open = context.picker;
    const name = target ? `To ${agentName(target)}` : picked ? `${agentName(picked)} is unavailable` : "No local agent available";
    const tabName = cleanText(target?.tab_name, 44);
    const hint = target ? "" : all.length ? "Choose another local agent to send this note."
      : "Start a local agent in this space to send notes. You can queue or copy a draft meanwhile.";
    return v_flex().gap(3)
      .child(h_flex().gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(12).child(name + (tabName && tabName !== agentName(target) ? ` · ${tabName}` : "")))
        .when(open || all.length > Number(Boolean(target)), (row) => row.child(control(t, "browser-recipient", open ? "Close recipients"
          : target ? "Change recipient" : "Choose recipient", (cx) => {
            if (tab !== this.tab || space() !== id || noteBusy(context)) return;
            context.picker = !open;
            cx.notify();
          }, { disabled: this.sending }))))
      .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(t.muted).child(hint)))
      .when(open && all.length > 0, (el) => el.child(scrollRows("browser-recipient-list", all.length,
        RECIPIENT_ROW, RECIPIENT_MAX, RECIPIENT_GAP, 2 * RECIPIENT_PADDING)
        .p(RECIPIENT_PADDING).gap(RECIPIENT_GAP).rounded(6).bg(t.raised)
        .children(all.map((agent) => {
          const label = agentName(agent), detail = cleanText(agent.tab_name, 44);
          const chosen = agent.address === target?.address;
          return h_flex().id("browser-recipient-" + agent.address).role("button")
            .accessibility_label(`${label}${detail && detail !== label ? `, ${detail}` : ""}, ${agent.address}${chosen ? ", selected" : ""}`)
            .gap(6).px(6).h(RECIPIENT_ROW).flex_none().rounded(5).items_center().text_size(11)
            .when(chosen, (row) => row.bg(t.accent).text_color(t.accent_foreground))
            .cursor_pointer().hover((row) => chosen ? row.opacity(0.88) : row.bg(t.hover))
            .on_click((_event, cx) => this.chooseRecipient(cx, tab, id, agent.address))
            .child(div().flex_1().min_w(0).truncate().child(label + (detail && detail !== label ? ` · ${detail}` : "")))
            .child(div().flex_none().child(agent.address));
        }))));
  }

  notes(t) {
    const tab = this.tab, id = space(), context = this.noteContext(tab, id);
    const all = this.recipients(), target = this.recipient(all, id, tab);
    const pins = this.pins(id, tab), batch = this.batch(), chosen = this.onlyPinId();
    const eligible = batch.filter((pin) => this.pinMatches(pin, tab, target));
    const recovery = batch.filter((pin) => !eligible.includes(pin));
    const { draft, feedback, picker, reviewing, sending } = context;
    const sendDisabled = !target || noteBusy(context) || picker;
    const current = () => this.tab === tab && space() === id;
    return v_flex().flex_none().gap(5).p(7).bg(t.surface).border_t_1().border_color(t.border)
      .child(this.recipientRow(t, tab, id, all, target))
      .when(pins.length > 0, (el) => el
        .child(div().text_size(11).text_color(t.muted).child(`${pins.length} queued`))
        .child(scrollRows("browser-pin-list", pins.length, 27, 112, 1).gap(1)
          .children(pins.map((pin, i) => h_flex().id(pin.id).items_center().gap(5).h(27).flex_none().text_size(11).rounded(5)
            .when(chosen === pin.id, (row) => row.bg(t.raised))
            .child(div().size(17).rounded(4).bg(t.accent).text_color(t.accent_foreground).text_center().child(String(pin.number || i + 1)))
            .child(div().id("browser-select-" + pin.id).role("button").accessibility_label("Select note " + (i + 1)).flex_1().min_w(0).truncate()
              .cursor_pointer().on_click((_event, cx) => { if (current()) this.selectPin(chosen === pin.id ? null : pin.id, cx); }).child(pin.note || pinLabel(pin)))
            .when(!this.pinMatches(pin, tab, target), (el) => el.child(div().max_w(94).truncate().text_color(t.muted)
              .child(pin.delivery?.target ? `For ${agentName(pin.delivery.target)}` : "Unassigned")))
            .when(Boolean(filingScreenshot(pin)), (el) => el.child(div().text_color(t.dim).child("PNG")))
            .child(control(t, "browser-edit-" + pin.id, "Edit note " + (i + 1), (cx) => { if (current()) this.editPin(pin.id, cx); }, {
              icon: "pencil-square", disabled: Boolean(draft || sending),
            }))
            .child(control(t, "browser-remove-" + pin.id, "Remove note " + (i + 1), (cx) => { if (current()) this.removePin(pin.id, cx); }, {
              icon: "x-mark", disabled: sending || draft?.pin.id === pin.id,
            })))))
        .when(!draft, (el) => el.child(h_flex().items_center().gap(5).flex_wrap().justify_end()
          .when(Boolean(chosen), row => row.child(control(t, "browser-note-all", "All notes", (cx) => { if (current()) this.selectPin(null, cx); })))
          .child(control(t, "browser-review", "Review draft", (cx) => {
            if (current()) { context.reviewing = !context.reviewing; cx.notify(); }
          }, { active: reviewing, disabled: !batch.length }))
          .when(Boolean(target && recovery.length), row => row.child(control(t, "browser-assign-notes",
            `Assign ${recovery.length} queued ${recovery.length === 1 ? "note" : "notes"} to ${agentName(target)}`,
            (cx) => this.assignQueued(cx, tab, id, target, recovery), { disabled: sendDisabled }))))))
      .when(Boolean(reviewing && batch.length && !draft), (el) => el.child(this.review(t, batch, current)))
      .when(Boolean(feedback), (el) => el.child(div().text_size(11)
        .text_color(feedback.error ? t.blocked : sending ? t.muted : t.done).child(feedback.text)));
  }

  review(t, batch, current) {
    const lines = noteMessage(batch).split("\n");
    return v_flex().gap(5).p(7).rounded(7).bg(t.raised)
      .child(h_flex().gap(5).items_center().child(div().flex_1().truncate().text_size(11).text_color(t.muted).child("Nothing has been sent. Copy this to paste it yourself."))
        .child(control(t, "browser-copy-draft", "Copy draft", (cx) => { if (current()) this.copyDraft(cx, batch); })))
      .child(scrollRows("browser-draft-scroll", lines.length, 17, 92)
        .children(lines.map((line) => div().flex_none().text_size(11).text_color(t.foreground).child(line || " "))));
  }

  diagnostics(t) {
    const kind = this.diagnostic;
    const { logs = [], diagnosticError } = this.tab;
    return v_flex().id("browser-diagnostics").bg(t.surface).border_t_1().border_color(t.border).flex_none().gap(4).p(6)
      .child(h_flex().px(3).items_center().gap(6)
        .child(div().flex_none().text_size(12).font_semibold().child(kind === "console" ? "Console" : "Network"))
        .child(div().flex_1().min_w(0).truncate().text_color(t.dim).text_size(11).child(diagnosticError || (logs.length ? "Most recent first" : "No entries")))
        .child(control(t, "browser-refresh-logs", "Refresh", (cx) => this.diagnose(kind, cx)))
        .child(control(t, "browser-close-logs", "Close diagnostics", (cx) => { this.diagnostic = null; cx.notify(); }, { icon: "x-mark" })))
      .when(logs.length > 0, (el) => el.child(scrollRows("browser-diagnostics-list", logs.length, 18, 108)
        .children(logs.map((entry, index) => div().id("browser-log-" + index).h(18).flex_none().truncate().px(3).py(2).text_size(10.5).font_family("monospace").text_color(t.muted)
          .child(kind === "console" ? cleanText(entry.level + "  " + entry.text, 220)
            : cleanText([entry.status || entry.error, entry.method, entry.url].filter(Boolean).join("  "), 220))))));
  }

  render() {
    const t = theme(), context = this.noteContext(), design = this.page.inspecting;
    const draft = this.draft, hint = this.page.error ? errorHint(this.page.error) : "";
    const phone = this.tab.devicePreview, chrome = { ...t, ...CHROME };
    const notice = (design && this.captureError) || ((design || context.feedback?.error) && context.feedback?.text);
    const picked = this.designAnchor, layout = this.composeLayout(draft, context);
    const anchor = design && !this.page.error && picked?.tab === this.tab && picked.space === space()
      && picked.pin === draft?.pin.id && noteAnchor(picked.geometry, this.previewSize, layout.height);
    const frame = v_flex().id("browser-page-frame").relative().size_full().min_h(0).min_w(0).overflow_hidden()
      .when(Boolean(phone), el => el.max_w(PHONE.width).max_h(PHONE.height).bg(t.background))
      .on_size_change((size, cx) => { this.previewSize = size; if (this.draft) cx.notify(); })
      .child(this.page.error
        ? v_flex().gap(8).p(14).child(div().text_size(14).font_semibold().child("Couldn't open this page"))
          .when(Boolean(hint), el => el.child(div().text_size(12).text_color(t.foreground).child(hint)))
          .child(div().text_size(12).text_color(t.muted).child(this.page.error))
          .child(h_flex().child(control(t, "browser-retry", "Try again", cx => this.retry(cx))))
        : this.started ? BrowserSurface.new(this.tab.id).size_full()
          : v_flex().gap(6).p(16).child(div().text_size(14).font_semibold().child("Open a development preview"))
            .child(div().text_size(12).text_color(t.dim).child("Start your server, then enter its address above.")))
      .when(Boolean(draft && (design || draft.editing)), el => el.child(pageOverlay(div().id(anchor ? "browser-anchored-editor" : "browser-note-dock")).absolute()
        .flex_none().rounded(13).bg("#272a2d").border_1().border_color("#52748d").shadow_md().overflow_hidden()
        .when(Boolean(anchor), el => el.left(anchor.left).w(anchor.width).h(anchor.height)
          .when(anchor.below, el => el.top(anchor.offset)).when(!anchor.below, el => el.bottom(anchor.offset)))
        .when(!anchor, el => el.right(7).bottom(8).w(320).max_w("95%").h(layout.height))
        .child(this.compactNote(t, draft, layout))));
    return v_flex().id("browser-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).min_w(0).overflow_hidden().rounded(8).bg(t.background).text_color(t.foreground)
      .on_size_change(({ width }, cx) => { if (width !== this.chromeWidth) { this.chromeWidth = width; cx.notify(); } })
      .when(design, el => el.border_1().border_color(DESIGN.accent).child(this.annotationHeader()))
      .when(!design, el => el.child(this.tabStrip()).child(this.toolbar()))
      .child(v_flex().id("browser-viewport").relative().flex_1().min_h(0).min_w(0).overflow_hidden()
        .on_size_change(({ height }, cx) => { this.bodyHeight = height; if (this.noteContext().menu) cx.notify(); })
        .when(Boolean(phone), el => el.p(10).items_center().justify_center().bg(CHROME.tabs))
        .child(frame)
        // GPUI clips the browser texture to a rectangle. These decorative
        // corners sit below the controls and don't install pointer handlers.
        .when(!design && !this.diagnostic, el => el
          .child(browserIcon("corner-left", 8).absolute().bottom(0).left(0).text_color(CHROME.tabs))
          .child(browserIcon("corner-right", 8).absolute().bottom(0).right(0).text_color(CHROME.tabs)))
        .when(Boolean(context.menu), el => el.child(this.inspectorMenu(design ? t : chrome, context)))
        .when(!context.menu && !draft && Boolean(notice), el =>
          el.child(pageOverlay(div().id("browser-note-notice")).absolute().bottom(7).right(7).max_w("95%").p(6).rounded(5).bg(design ? t.surface : chrome.surface)
            .text_size(11).text_color(this.captureError || context.feedback?.error ? t.blocked : (design ? t.muted : chrome.foreground))
            .child(notice))))
      .when(Boolean(this.diagnostic), el => el.child(this.diagnostics(design ? t : chrome)));
  }
}
