import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { randomUUID } from "crypto";
import * as herdr from "herdr";
import { BrowserSurface, browserActivate, browserRelease, browserRequest, browserNextEvent, browserFocus, browserRegion, agents, terminals, panes, focused, spaces, window, layout, props, shared, setShared, run, theme, notify, openOverlay, nextCommand } from "herdr";
import { addressFor, cleanNote, cleanText, eligibleRecipients, errorHint, evidenceRect, filingScreenshot, localPaths, makePin, makeRegionPin, MAX_PINS, noteMessage, withFilingScreenshot } from "./state.js";
import { describeRuntimeError } from "./runtime-setup.js";
import { noteAnchor } from "./note-anchor.js";
import { insertChip, readComment, removeChip, seedComment } from "./note-runs.js";
import { submitBrowserNotes } from "./delivery.js";
import { clampDimension, cssDimension, DEVICE_DPRS, DEVICE_SCALES, DEVICES, deviceGrips, devicePreset, dockWidth, dprLabel, fitDevice, initialDevice, MAX_SIDE, MIN_SIDE, percent, RESPONSIVE } from "./device.js";
import { kx, look, popoverOn, menuSeparator, MONO, soft, spinner } from "./look.js";
import { findServers } from "./servers.js";
import { Forwards, loopbackTarget, machineOf } from "./remote.js";
import { readSchemes, readZooms, SCHEMES, setScheme, setZoom, stepZoom, ZOOM_LEVELS, zoomHost, zoomPercent } from "./zoom.js";
import { keepSpaces, liveRecord, loadedMachines, pushClosed, putOwner, readRestore, restoreEntry, stripScroll } from "./tabs.js";

const EMPTY = { url: "", title: "", loading: false, canBack: false, canForward: false, error: null, inspecting: false };
const ICONS = "mods/workspace-chrome/icons/heroicons/";
const ADDRESS = "browser.last-address";
const QUEUE = "browser.notes";
const BATCH_MODE = "browser.batch-edits";
const DEVTOOLS_WIDTH = "browser.devtools-width";
const ZOOM = "browser.zoom";
const APPEARANCE = "browser.appearance";
const SCHEME_LABELS = { system: "System", light: "Light", dark: "Dark" };
const CLEARED = "browser.cleared";
const RESTORE = "browser.saved-tabs";
const REOPEN = "browser.reopen-tab";
// Spaces whose Browser agents may not use, `{ [space id]: false }`; Kavex refuses their `kavex browser` commands.
const AGENT_ACCESS = "browser.agent-access";
const AGENT_ICON = "mods/workspace-chrome/icons/agent.svg";
const BROWSER_ICONS = "mods/browser/icons/";
const hero = name => ICONS + name + ".svg";
const deviceLabel = tab => tab.devicePreview ? "Return to desktop preview" : "Device preview";
const devtoolsLabel = tab => tab.devtoolsWanted ? "Close DevTools" : "DevTools";
const MAX_ELEMENTS = 12;
const evidenceFor = (pin) => pin.kind === "element" ? (Array.isArray(pin.elements) && pin.elements.length ? pin.elements : [pin]) : [];
const sameElement = (a, b) => a.selectionId && b.selectionId ? a.selectionId === b.selectionId
  : a.selector && b.selector ? a.selector === b.selector : a.tag === b.tag && JSON.stringify(a.rect) === JSON.stringify(b.rect);
const elementRefs = (elements) => elements.map(({ selector, selectionId }) => ({ selector, ...(selectionId ? { selectionId } : {}) }));
const selectionKey = (refs) => JSON.stringify(refs.map(ref => JSON.stringify(ref)).sort());
const noteBusy = (context) => context.sending || context.filing;
const findNode = (node, id) => node?.id === id ? node : (node?.children ?? []).reduce((found, child) => found ?? findNode(child, id), null);
const chipWidth = label => Math.min(120, Math.max(24, 14 + [...label].length * 6.6));
const charWidth = (ch) => {
  const code = ch.charCodeAt(0);
  if (code > 127) return 13.0;
  if (" ilI1jftr.,:;!'|".includes(ch)) return 4.4;
  if ("mwMW@%#".includes(ch)) return 10.6;
  if (code >= 65 && code <= 90) return 8.4;
  return 7.4;
};
// Compact inline composer starts at 380 px (44 px tall) and immediately expands to a 420 px
// full-width writing canvas with a bottom action bar once text grows or breaks onto a new line.
const NOTE_WIDTH = 380, NOTE_EXPANDED_WIDTH = 420, NOTE_CONTROLS = 92, NOTE_ROWS = 6;
const NOTE_LINE = 20, NOTE_BUTTON = 30, NOTE_PAD = 12, NOTE_FOOTER = 32 + 2 * NOTE_PAD;
const FILE_ROW = 36, MAX_FILES = 12;
const draftContent = draft => ({ ...draft.input.content(), filePaths: draft.filePaths });
const pathCount = paths => paths.length === 1 ? "1 path" : `${paths.length} paths`;
const NOTE_CONTEXT = "KavexBrowserNote";
const SEND_NOTE = "kavex-browser-send-note";
const CANCEL_NOTE = "kavex-browser-cancel-note";
const ADDRESS_CONTEXT = "KavexBrowserAddress";
const SERVER_KEYS = { up: "kavex-browser-server-up", down: "kavex-browser-server-down",
  enter: "kavex-browser-server-open", escape: "kavex-browser-server-close" };
const cancelLabel = draft => draft.submitting ? "Close editor" : draft.editing ? "Cancel edit" : "Cancel annotation";
const tokenKey = (tokens) => tokens.map(span => span.token.id).join("\0");
const sameTheme = (a, b) => {
  if (!a || !b) return false;
  let countA = 0, countB = 0;
  for (const key in a) {
    countA++;
    if (a[key] !== b[key]) return false;
  }
  for (const _ in b) countB++;
  return countA === countB;
};
const sameAnchor = (a, b) => a === b || Boolean(a && b && a.left === b.left && a.width === b.width
  && a.offset === b.offset && a.height === b.height && a.below === b.below);
const space = () => spaces().find((item) => item.active)?.id ?? "";
// Match native visible_blocks: hidden nodes and inactive stack children do not
// change the owner. focused().agent can differ from the model's terminal.
const showsAgent = node => {
  if (!node || node.hidden) return false;
  if (node.content?.agent) return true;
  const children = node.children ?? [];
  return node.type === "stack"
    ? showsAgent(children.find(child => child.id === node.active && !child.hidden) ?? children.find(child => !child.hidden))
    : children.some(showsAgent);
};
const selectedTerminal = () => {
  const f = focused();
  return (showsAgent(layout()) && f?.agent) || f?.shown || f?.terminal || f?.tab || null;
};
const ownerKey = id => JSON.stringify([id, selectedTerminal()]);
const agentName = (agent) => cleanText(agent?.tab_name || agent?.program?.name || agent?.address, 44) || "agent";
const targetFor = (agent) => ({ address: agent.address, program: { name: agentName(agent) }, tab_name: agent.tab_name });
const pinLabel = (pin) => pin.kind === "region" ? "Screenshot region" : pin.selector || pin.tag;
const fileSize = (bytes) => !Number.isFinite(bytes) ? "" : bytes < 1000 ? `${bytes} B`
  : bytes < 1e6 ? `${(bytes / 1e3).toFixed(bytes < 1e4 ? 1 : 0)} KB`
  : bytes < 1e9 ? `${(bytes / 1e6).toFixed(bytes < 1e7 ? 1 : 0)} MB` : `${(bytes / 1e9).toFixed(1)} GB`;
const folderName = () => ({ macos: "Finder", windows: "Explorer" })[window()?.platform] ?? "Files";
const downloadStatus = (d) => d.state === "failed" ? d.error || "Download failed"
  : d.state === "done" ? fileSize(d.size)
  : d.total ? `${fileSize(d.size)} of ${fileSize(d.total)}` : d.size ? fileSize(d.size) : "Downloading…";
const prettyError = (error) => cleanText(error?.message ?? String(error), 400) || "The browser didn't respond.";
const savedValue = (key) => {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
};
const saveValue = (key, value) => {
  try { localStorage.setItem(key, value); } catch {}
};
const makeTab = (id, lastAddress = "", saved = {}) => ({
  id, lastAddress, address: lastAddress, displayedAddress: lastAddress, editingAddress: false,
  started: false, devicePreview: false, ...saved, device: { ...initialDevice(), ...saved.device },
  page: { ...EMPTY, ...saved.page }, commandId: 0, diagnosticId: 0, filingRevision: 0,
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

function dragLayer(id, style, move, finish) {
  const stop = (_event, cx) => { cx.stop_propagation(); finish(cx); };
  return style(div().id(id).absolute().inset(0))
    .on_mouse_move((event, cx) => { cx.stop_propagation(); move(event, cx); })
    .on_mouse_up("left", stop).on_mouse_down("left", stop)
    .on_hover((hovered, cx) => { if (!hovered) finish(cx); })
    .on_mouse_down_out((_event, cx) => finish(cx));
}

function gripCursor(el, dx, dy) {
  if (!dx) return el.cursor_row_resize();
  if (!dy) return el.cursor_col_resize();
  return dx === dy ? el.cursor_nwse_resize() : el.cursor_nesw_resize();
}

const RECIPIENT_ROW = 32, RECIPIENT_GAP = 2, RECIPIENT_PADDING = 4, RECIPIENT_MAX = 144;
const PIN_ROW = 34, PIN_MAX = 140, LOG_ROW = 22, LOG_MAX = 132, DRAFT_LINE = 18, DRAFT_MAX = 108;
// Menus: 6 px padding, 30 px rows 2 px apart, an 11 px separator.
const MENU_ROW = 30, MENU_GAP = 2, MENU_SEPARATOR = 11, MENU_LABEL = 22, FEEDBACK = 20;
const DOWNLOAD_ROW = 44, DOWNLOAD_SHOWN = { done: 8000, failed: 12000 };
const SERVER_ROW = 34, SERVER_POLL = 3000, SERVER_SLOW = 15000;

const icon = path => svg(path).size(16).flex_none();
const separator = (k, color = k.border) => div().w(1).h(18).flex_none().bg(color);

// Every control takes Enter and Space like a click; keyboard focus draws a 2 px ring.
function activateButton(el, action, k) {
  return el.tab_index(0).focus(style => style.border_2().border_color(k.foreground))
    .on_key_down((event, cx) => {
      if (event.key !== "enter" && event.key !== "space") return;
      if (event.modifiers?.control || event.modifiers?.alt || event.modifiers?.platform) return;
      cx.stop_propagation();
      action(cx);
    })
    .on_click((_event, cx) => action(cx));
}

// Icon buttons: 28 px (radius 9), secondary text, the card fill on hover, the pill fill when on.
function iconControl(k, id, label, path, action, { size = 28, active = false, disabled = false, focus, color } = {}) {
  return h_flex().id(id).role("button").accessibility_label(label).tooltip(label).size(size).flex_none()
    .rounded(size > 24 ? 9 : 8).items_center().justify_center()
    .text_color(disabled ? k.text_faint : active ? k.foreground : color ?? k.text_secondary)
    .when(Boolean(focus), el => el.track_focus(focus))
    .when(active, el => el.bg(k.pill))
    .when(!disabled, el => activateButton(el.cursor_pointer().hover(s => s.bg(active ? k.pill : k.card).text_color(k.foreground)), action, k))
    .child(icon(path));
}

// Design, X-ray and Rulers: 28 px pills. On is the accent fill, the design's mark of state.
function pillToggle(k, id, label, text, path, on, action, { disabled = false, iconOnly = false } = {}) {
  return h_flex().id(id).role("button").accessibility_label(label).tooltip(label).h(28).flex_none().items_center().rounded(14)
    .when(iconOnly, el => el.w(28).justify_center()).when(!iconOnly, el => el.pl(9).pr(11).gap(6))
    .text_color(on ? k.accent_foreground : disabled ? k.text_faint : k.text_secondary)
    .when(on, el => el.bg(k.accent).font_semibold()).when(on && disabled, el => el.opacity(0.6))
    .when(!disabled, el => activateButton(el.cursor_pointer().hover(s => on ? s.opacity(0.88) : s.bg(k.card).text_color(k.foreground)), action, k))
    .child(icon(path))
    .when(!iconOnly, el => el.child(text));
}

// The kit's buttons, focusable: primary is solid, secondary the pill fill, ghost bare.
function textButton(k, id, label, action, { kind = "secondary", large = false, disabled = false, active = false, path } = {}) {
  const [bg, fg] = disabled ? [null, k.text_faint] : kind === "primary" ? [k.solid, k.solid_foreground]
    : kind === "ghost" && !active ? [null, k.text_secondary] : [k.pill, k.foreground];
  const h = large ? 30 : 26;
  return h_flex().id(id).role("button").accessibility_label(label).h(h).px(large ? 14 : 11).gap(6).flex_none()
    .items_center().justify_center().rounded(h / 2).text_size(large ? 13 : 12).text_color(fg)
    .when(kind === "primary", el => el.font_semibold())
    .when(Boolean(bg), el => el.bg(bg))
    .when(!disabled, el => activateButton(el.cursor_pointer().hover(s => bg ? s.opacity(0.88) : s.bg(k.hover).text_color(k.foreground)), action, k))
    .when(Boolean(path), el => el.child(icon(path)))
    .child(div().min_w(0).truncate().child(label));
}

// A menu row as the kit draws them: 30 px, radius 9, an optional muted icon, a tick when on.
function menuRow(k, id, label, action, { path, disabled = false, checked = false } = {}) {
  return h_flex().id(id).role("button").accessibility_label(label).min_h(MENU_ROW).px(9).gap(10).flex_none().items_center()
    .rounded(9).text_color(disabled ? k.text_faint : k.foreground)
    .when(!disabled, el => activateButton(el.cursor_pointer().hover(s => s.bg(k.hover)), action, k))
    .when(Boolean(path), el => el.child(icon(path).text_color(disabled ? k.text_faint : k.muted)))
    .child(div().flex_1().min_w(0).truncate().child(label))
    .when(checked, el => el.child(icon(kx("check")).text_color(k.accent)));
}

// Sending, sent, or not sent: a spinner or a tick or a warning beside the words.
function feedbackLine(k, { error, text }, sending) {
  return h_flex().min_h(FEEDBACK).px(9).gap(8).flex_none().items_center().text_size(12)
    .text_color(error ? k.failed_text : sending ? k.text_secondary : k.done)
    .child(sending && !error ? spinner(k, 14, k.text_secondary) : icon(kx(error ? "warn" : "check")))
    .child(div().flex_1().min_w(0).child(text));
}

export default class Browser extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.browserOptionsFocus = cx.focus_handle();
    this.browserMenuFocus = cx.focus_handle();
    this.deviceMenuFocus = cx.focus_handle();
    this.deviceTriggerFocus = Object.fromEntries(["preset", "scale", "dpr"].map(key => [key, cx.focus_handle()]));
    this.contexts = new Map();
    this.keptTabs = new Map();
    this.nextTabId = Number(sessionStorage.getItem("browser.next-tab")) || readTabs()?.next || 0;
    const host = props(), pinned = host?.pane || host?.browserTab || host?.overlay;
    // A standalone copy can initialize before its new mod tab's focus is
    // published. Its per-copy store pins the original owner across remounts.
    this.owner = (host?.browserTab && host.browserOwner && JSON.stringify(host.browserOwner))
      || (pinned && savedValue("browser.host-owner")) || ownerKey(space());
    if (pinned) saveValue("browser.host-owner", this.owner);
    const context = this.loadContext(this.owner, host?.browserOwner?.[0] ?? space());
    this.tabs = context.tabs;
    this.tab = context.tab;
    this.deviceInputs = Object.fromEntries(["width", "height"].map(axis => {
      const input = InputState.new({ value: String(this.tab.device[axis]) });
      input.on("focus", (_e, cx) => this.closeDeviceMenu(cx));
      input.on("submit", (_e, cx) => this.commitDeviceDimension(axis, cx));
      input.on("blur", (_e, cx) => this.commitDeviceDimension(axis, cx));
      return [axis, input];
    }));
    this.queue = readQueue();
    this.cleared = shared(CLEARED);
    this.pendingPins = new Set();
    this.claimLegacyPins(context.space);
    this.adoptNotes(context);
    this.batchEdits = savedValue(BATCH_MODE) === "true";
    const dockWidth = Number(savedValue(DEVTOOLS_WIDTH));
    this.dockWidth = Number.isFinite(dockWidth) && dockWidth > 0 ? dockWidth : undefined;
    this.designAnchor = null;
    this.region = false;
    this.addressFocused = false;
    this.pinId = 0;
    this.setupCopied = null;
    this.addressInput = InputState.new({ value: this.tab.address, placeholder: "Type a URL" });
    this.addressInput.on("change", (_e, cx) => {
      this.serverPick = this.serverMenuClosed = null;
      this.tab.address = this.addressInput.value();
      this.tab.addressError = null;
      this.tab.editingAddress = this.tab.address !== this.tab.displayedAddress;
      this.saveTabsSoon(cx);
      cx.notify();
    });
    this.addressInput.on("submit", (_e, cx) => this.go(cx));
    this.addressInput.on("focus", (_e, cx) => { this.addressFocused = true; this.serverPick = this.serverMenuClosed = null; cx.notify(); });
    this.addressInput.on("blur", (_e, cx) => { this.addressFocused = false; this.serverPick = this.serverMenuClosed = null; cx.notify(); });
    this.zooms = readZooms(savedValue(ZOOM));
    this.schemes = readSchemes(savedValue(APPEARANCE));
    this.unsupported = new Set();
    this.forwards = new Forwards(herdr.hc);
    this.find = null;
    this.findSeq = 0;
    this.findInput = InputState.new({ placeholder: "Find on page" });
    this.findInput.on("change", (_e, cx) => this.searchSoon(cx));
    this.findInput.on("submit", (e, cx) => this.runFind(e?.shift ? -1 : 1, cx));
    // Match at the native textarea's Input depth. Shift+Enter stays native.
    cx.bind_keys?.([
      { keystroke: "enter", action: SEND_NOTE, context: NOTE_CONTEXT + " > Input" },
      { keystroke: "escape", action: CANCEL_NOTE, context: NOTE_CONTEXT + " > Input" },
      ...Object.entries(SERVER_KEYS).map(([keystroke, action]) => ({ keystroke, action, context: ADDRESS_CONTEXT + " > Input" })),
    ]);
    cx.timer.after(0, (cx) => this.start(cx));
  }

  get page() { return this.tab.page; }
  set page(page) { this.tab.page = page; }
  get lastAddress() { return this.tab.lastAddress; }
  get editingAddress() { return this.tab.editingAddress; }
  get started() { return this.tab.started; }
  get diagnostic() { return this.tab.diagnostic; }
  set diagnostic(kind) { this.tab.diagnostic = kind; }

  currentSpace() {
    return this._frame ? this._frame.id : space();
  }

  selectedOwner(id = space()) {
    const host = props();
    return host?.pane || host?.browserTab || host?.overlay ? this.owner : ownerKey(id);
  }

  ownsSelection(tab) {
    return tab === this.tab && tab.owner === this.selectedOwner();
  }

  themeLook() {
    const raw = theme();
    if (!sameTheme(this._rawTheme, raw)) {
      this._rawTheme = { ...raw };
      this._look = look(raw);
    }
    return this._look;
  }

  noteContext(tab = this.tab, id = this.currentSpace()) {
    if (!tab.noteContexts.has(id)) tab.noteContexts.set(id, {});
    return tab.noteContexts.get(id);
  }

  get draft() { return this.noteContext().draft ?? null; }
  get noteInput() { return this.draft?.input; }
  get sending() { return Boolean(noteBusy(this.noteContext())); }

  loadContext(key, spaceId) {
    if (this.contexts.has(key)) return this.contexts.get(key);
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem("browser.tabs:" + key) || "null"); } catch {}
    // Claim the old shared browser once. A new owner must never inherit it.
    const legacyOwner = savedValue("browser.legacy-owner");
    const legacy = !legacyOwner || legacyOwner === key;
    if (!legacyOwner) saveValue("browser.legacy-owner", key);
    if (!saved && legacy) saved = readTabs();
    const kept = readRestore(savedValue(RESTORE))[key];
    const last = savedValue(ADDRESS + ":" + key) || (legacy ? savedValue(ADDRESS) : "");
    let previewOwner = sessionStorage.getItem("browser.preview-owner");
    if (!previewOwner) {
      previewOwner = readTabs()?.tabs?.length ? legacyOwner || key : key;
      sessionStorage.setItem("browser.preview-owner", previewOwner);
    }
    const firstId = () => previewOwner === key ? "preview" : this.newTabId();
    // After a restart the tabs come back unloaded: the selected one loads now, the others when picked.
    const tabs = saved?.tabs?.length ? saved.tabs.map(tab => makeTab(tab.id, tab.lastAddress, tab))
      : kept?.tabs.length ? kept.tabs.map(({ url, title = "", device, devicePreview }, i) =>
        makeTab(i ? this.newTabId() : firstId(), url, { page: { title }, device, devicePreview }))
      : [makeTab(firstId(), last)];
    const active = saved?.tabs?.length ? tabs.find(tab => tab.id === saved.active) : kept && tabs[kept.active];
    const context = { key, space: spaceId, tabs, tab: active ?? tabs[0], closed: kept?.closed ?? [] };
    for (const tab of tabs) { tab.owner = key; tab.ownerSpace = spaceId; }
    this.contexts.set(key, context);
    return context;
  }

  newTabId() {
    const id = `tab-${++this.nextTabId}`;
    sessionStorage.setItem("browser.next-tab", String(this.nextTabId));
    return id;
  }

  activateTab(tab = this.tab) {
    const session = browserActivate(tab.id);
    if (typeof session === "string" && session) tab.session = session;
  }

  switchContext(key, spaceId, cx, navigating = false) {
    if (key === this.owner) return;
    this.tab.filingRevision++;
    this.cancelRegion();
    this.contexts.get(this.owner).tab = this.tab;
    this.saveTabs();
    const context = this.loadContext(key, spaceId);
    this.owner = key;
    this.tabs = context.tabs;
    this.tab = context.tab;
    this.claimLegacyPins(spaceId);
    this.adoptNotes(context);
    this.designAnchor = this.captureError = this.deviceMenu = this.deviceDrag = this.dockDrag = null;
    this.closeFind(cx, false);
    this.addressInput.set_value(this.tab.address);
    this.refreshDeviceInputs();
    this.activateTab(this.tab);
    for (const tab of this.tabs) this.watch(tab, cx);
    this.restoreDevice(this.tab, cx);
    this.restoreDesignAnchor(this.tab);
    this.tab.annotations = undefined;
    this.syncAnnotations(cx, this.tab);
    if (!navigating && !this.started && this.lastAddress) this.restoreAddress(cx);
    this.saveTabs();
    cx.notify();
  }

  saveTabsSoon(cx) {
    const owner = this.owner;
    const token = (this._saveTabsToken = (this._saveTabsToken ?? 0) + 1);
    cx.timer.after(250, () => {
      if (this._saveTabsToken === token) this.saveTabs(owner);
    });
  }

  saveTabs(owner = this.owner) {
    if (owner === this.owner) this._saveTabsToken = (this._saveTabsToken ?? 0) + 1;
    const context = this.contexts.get(owner);
    if (!context) return;
    if (owner === this.owner) context.tab = this.tab;
    const tabs = context.tabs.map(({ id, lastAddress, address, displayedAddress, editingAddress, started, page, noteScope, noteContexts, device, devicePreview }) =>
      ({ id, lastAddress, address, displayedAddress, editingAddress, started, page, noteScope, device, devicePreview,
        noteTargets: Object.fromEntries([...noteContexts].filter(([, context]) => context.target).map(([id, context]) => [id, context.target])) }));
    try { sessionStorage.setItem("browser.tabs:" + owner, JSON.stringify({ active: context.tab.id, tabs })); } catch {}
    saveValue(ADDRESS + ":" + owner, context.tab.lastAddress);
    const entry = restoreEntry(context.tabs.map(liveRecord), context.tabs.indexOf(context.tab), context.closed);
    const json = JSON.stringify(entry);
    if (this.keptTabs.get(owner) === json) return;
    this.keptTabs.set(owner, json);
    saveValue(RESTORE, JSON.stringify(putOwner(readRestore(savedValue(RESTORE)), owner, entry)));
  }

  start(cx) {
    if (this.watching) return;
    this.watching = true;
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand(), pending = this.pendingClear;
        this.pendingClear = null;
        if (pending && command === "clear-" + pending.token) this.clearData(pending, cx);
      }
    });
    this.forgetClosedSpaces();
    const id = space(), selected = this.selectedOwner(id);
    if (this.owner !== selected) this.switchContext(selected, id, cx, true);
    else {
      this.activateTab(this.tab);
      for (const tab of this.tabs) this.watch(tab, cx);
      this.restoreDevice(this.tab, cx);
    }
    const open = this.readOpen(cx);
    if (open === "navigate") return;
    if (this.started) this.restore(cx);
    else if (this.lastAddress) this.restoreAddress(cx);
    else if (!open && !this.dockHidden()) this.focusAddress();
  }

  // Saved tabs of deleted spaces go, at start and as each machine's spaces load.
  forgetClosedSpaces() {
    const open = spaces(), loaded = JSON.stringify([...loadedMachines(open)]);
    if (this.checkedMachines === loaded) return;
    this.checkedMachines = loaded;
    const all = readRestore(savedValue(RESTORE)), kept = keepSpaces(all, open);
    if (Object.keys(kept).length < Object.keys(all).length) saveValue(RESTORE, JSON.stringify(kept));
  }

  dockHidden() {
    const host = props();
    if (host?.pane || host?.browserTab || host?.overlay) return false;
    const panel = findNode(layout(), "panel");
    return panel && (panel.hidden || findNode(panel, "panel-body")?.active !== "browser");
  }

  restoreAddress(cx) {
    // A terminal can start the mod while this owner's panel is closed.
    if (this.dockHidden()) this.restoreOnShow = this.tab;
    else this.go(cx, this.lastAddress, false);
  }

  watch(tab, cx) {
    if (tab.watching) return;
    tab.watching = true;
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

  addTab(cx, activate = true, opener, focus = true) {
    const owner = opener?.owner ?? this.owner, context = this.contexts.get(owner);
    const tab = makeTab(this.newTabId());
    tab.owner = owner; tab.ownerSpace = context.space;
    const id = context.space;
    if (opener) this.noteContext(tab, id).target = this.noteContext(opener, id).target;
    context.tabs.push(tab);
    this.watch(tab, cx);
    if (activate && owner === this.owner) this.selectTab(tab, cx, focus);
    else this.saveTabs(owner);
    return tab;
  }

  selectTab(tab, cx, focus = true) {
    if (tab.closed || tab.owner !== this.owner || tab === this.tab) return;
    this.tab.filingRevision++;
    this.cancelRegion();
    this.designAnchor = null;
    this.captureError = null;
    this.deviceMenu = this.deviceDrag = this.dockDrag = null;
    this.closeFind(cx, false);
    this.tab = tab;
    this.activateTab(tab);
    this.refreshDeviceInputs();
    this.restoreDevice(tab, cx);
    tab.annotations = undefined;
    this.restoreDesignAnchor(tab);
    this.syncAnnotations(cx, tab);
    this.addressInput.set_value(tab.address);
    if (!tab.started && tab.lastAddress && !tab.editingAddress) this.restoreAddress(cx);
    this.saveTabs();
    if (focus) {
      if (!tab.started) this.focusAddress();
      else cx.timer.after(0, () => { if (this.tab === tab) this.focusPreview(); });
    }
    cx.notify();
  }

  closeTab(tab, cx) {
    const index = this.tabs.indexOf(tab), context = this.contexts.get(this.owner);
    if (index < 0) return;
    if (tab.lastAddress) context.closed = pushClosed(context.closed, tab, index);
    this.tabs.splice(index, 1);
    const closingLast = !this.tabs.length;
    if (tab === this.tab) {
      if (this.tabs.length) this.selectTab(this.tabs[Math.min(index, this.tabs.length - 1)], cx);
      else this.addTab(cx, true, undefined, false);
    }
    tab.closed = true;
    tab.devtoolsWanted = false;
    tab.devtoolsSurface = null;
    for (const context of tab.noteContexts.values()) {
      if (!noteBusy(context)) context.draft?.input.release?.();
    }
    this.adoptNotes();
    browserRelease(tab.id);
    this.forwards.release(tab);
    this.saveTabs();
    if (closingLast) this.closePanel(cx);
    else cx.notify();
  }

  // Back where it was, in place of the blank tab left by closing the last one.
  reopenTab(cx) {
    const context = this.contexts.get(this.owner), last = context.closed.at(-1);
    if (!last) return;
    context.closed = context.closed.slice(0, -1);
    const blank = this.tabs.length === 1 && !this.started && !this.lastAddress && !this.tab.address ? this.tab : null;
    const tab = makeTab(this.newTabId(), last.url, { page: { title: last.title ?? "" }, device: last.device, devicePreview: last.devicePreview });
    tab.owner = this.owner; tab.ownerSpace = context.space;
    this.tabs.splice(Math.min(last.index, this.tabs.length), 0, tab);
    this.watch(tab, cx);
    this.selectTab(tab, cx);
    if (blank) this.closeTab(blank, cx);
  }

  readOpen(cx) {
    // Multiple terminals can ask before the first event (or even init) runs.
    // The signal wakes the copy. Each request carries its own original owner.
    let result = false;
    for (;;) {
      const open = shared("browser.open");
      if (open?.serial == null || String(open.serial) === this.openSerial) return result;
      this.openSerial = String(open.serial);
      const id = space(), selected = this.selectedOwner(id);
      const key = open.owner ? JSON.stringify(open.owner) : selected;
      const context = this.loadContext(key, open.owner?.[0] ?? id);
      if (key === selected) this.switchContext(key, context.space, cx, Boolean(open.url));
      const tab = key === this.owner ? this.tab : context.tab;
      const here = key === selected && !open.background;
      if (open.url) {
        this.watch(tab, cx);
        this.go(cx, open.url, false, tab, open);
        if (tab === this.tab) result = "navigate";
      } else if (here) {
        this.focusAddress();
        result ||= "address";
      }
      result ||= "background";
    }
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
        this.showDialog(tab, state?.dialog);
        tab.agent = state?.agent ?? null;
        this.syncZoom(tab, cx);
        this.syncSchemes(tab, cx);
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

  focusDraft() {
    const { draft, menu } = this.noteContext();
    if (draft && !menu && (this.page.inspecting || draft.editing)) draft.input.focus();
  }

  go(cx, raw = this.addressInput.value(), moveFocus = true, tab = this.tab, open) {
    if (!String(raw ?? "").trim()) return;
    let url;
    try { url = addressFor(raw); }
    catch (error) {
      // A mistyped address is shown under the field, with the address that failed in it (an open
      // request's isn't there yet); the page below stays as it was.
      if (tab === this.tab && raw !== this.addressInput.value()) this.addressInput.set_value(raw);
      tab.addressError = prettyError(error);
      cx.notify();
      return;
    }
    this.navigateTab(tab, url, cx, open);
    // The first navigation mounts the surface. Focus it after that render
    // only for a person submitting the address, not for restore or CLI open.
    if (moveFocus) cx.timer.after(0, () => { if (this.tab === tab) this.focusPreview(); });
  }

  navigateTab(tab, url, cx, open) {
    tab.lastAddress = url;
    tab.addressError = null;
    this.displayAddress(url, tab);
    const params = { url };
    if (open?.localStartup) params.localStartup = true;
    if (open?.byTerminal) params.owner = open.owner;
    const machine = this.machineFor(tab), target = machine && loopbackTarget(url);
    if (target) return this.forwardTo(tab, machine, target, params, cx);
    this.command("navigate", cx, this.pageParams(params, tab), tab);
  }

  machineFor(tab) {
    return machineOf(tab.ownerSpace, spaces());
  }

  // What a page's engine needs before it loads: the forwards it may use, and the color schemes
  // when they changed since it last got them.
  pageParams(params, tab) {
    const forwards = this.forwards.forwardsFor(tab), schemes = this.schemesFor(tab), key = JSON.stringify(schemes);
    const changed = key !== (tab.schemes ?? "{}");
    tab.schemes = key;
    return { ...params, ...(forwards.length ? { forwards } : {}), ...(changed ? { schemes } : {}) };
  }

  // Zoom and appearance belong to the server: a forwarded page's are kept by its machine and
  // address there, as the port here changes.
  hostKey(tab, url = tab.page.url) {
    const remote = this.forwards.remote(tab, url);
    return remote ? `${remote.machine}/${zoomHost(remote.url)}` : zoomHost(url);
  }

  // The chosen color schemes by the host this tab loads them from, forwarded pages by their port here.
  schemesFor(tab) {
    const schemes = Object.fromEntries(Object.entries(this.schemes).filter(([host]) => !host.includes("/")));
    for (const { machine, port, remote } of this.forwards.forwardsFor(tab)) {
      const local = `localhost:${port}`, scheme = this.schemes[`${machine}/${remote}`];
      delete schemes[local];
      if (scheme) schemes[local] = scheme;
    }
    return schemes;
  }

  // In a space on another machine, localhost is that machine: load it through a forward, or
  // without `hc forward` here as before (a failure then says where it runs).
  forwardTo(tab, machine, target, params, cx) {
    const id = ++tab.commandId;
    tab.started = true;
    tab.page = { ...tab.page, error: null, loading: true };
    cx.notify();
    cx.spawn(async (cx) => {
      let entry;
      try { entry = await this.forwards.acquire(tab, machine, target); }
      catch (error) {
        if (tab.closed || id !== tab.commandId) return;
        tab.page = { ...tab.page, error: `Couldn't forward ${target.authority} from ${machine}: ${prettyError(error)}`, loading: false };
        return cx.notify();
      }
      if (tab.closed || id !== tab.commandId) return;
      const url = entry ? params.url.replace(target.authority, `localhost:${entry.port}`) : params.url;
      this.command("navigate", cx, this.pageParams({ ...params, url }, tab), tab);
    });
  }

  applyPage(details, tab = this.tab) {
    if (!details || typeof details.url !== "string") return;
    if (details.url !== tab.page.url || (details.loading && !tab.page.loading)
      || (!details.inspecting && tab.page.inspecting) || (details.error && !tab.page.error)) tab.filingRevision++;
    if (tab === this.tab && (details.url !== tab.page.url || !details.inspecting || details.loading)) this.cancelRegion();
    if (details.loading || details.url !== tab.page.url) {
      tab.annotations = undefined;
      if (this.find?.tab === tab) Object.assign(this.find, { matches: null, searched: false });
    }
    // Some engines reset zoom when a page loads; zoomed pages get theirs again.
    if (tab.page.loading && !details.loading && (tab.zoom ?? 1) !== 1) tab.zoom = undefined;
    tab.page = { ...EMPTY, ...details };
    const shown = this.forwards.remote(tab, details.url)?.url ?? details.url;
    if (/^https?:\/\//i.test(details.url)) {
      tab.lastAddress = shown;
    }
    if (!tab.editingAddress) this.displayAddress(details.url === "about:blank" ? "" : shown, tab);
    if (this.designAnchor?.tab === tab && (!details.inspecting || details.loading || details.error || details.url !== this.designAnchor.url)) this.designAnchor = null;
    this.saveTabs(tab.owner);
  }

  receive(event, cx, tab = this.tab) {
    if (event?.event === "open") return this.readOpen(cx);
    if (event?.event === "agentAsk") return this.answerAgent(event.data ?? {}, tab, cx);
    if (event?.event === "popup" && typeof event.data?.token === "string") {
      const popup = this.addTab(cx, false, tab);
      if (event.data.activate === true && tab === this.tab) {
        popup.started = true;
        this.selectTab(popup, cx);
      }
      return this.command("adopt", cx, this.pageParams({ token: event.data.token }, popup), popup);
    }
    if (event?.event === "dialog") {
      this.showDialog(tab, event.data);
      if (tab === this.tab) cx.notify();
      return;
    }
    if (event?.event === "agent") {
      tab.agent = event.data ?? null;
      if (tab === this.tab) cx.notify();
      return;
    }
    if (event?.event === "download") return this.downloaded(event.data, cx);
    if (event?.event === "devtools") {
      if (event.data?.open === false && tab.devtoolsSurface && tab.devtoolsPending !== "close") {
        tab.devtoolsSurface = null;
        tab.devtoolsWanted = false;
        if (tab === this.tab) { this.dockDrag = null; cx.notify(); }
      }
      return;
    }
    if (event?.event === "emulation-layout") {
      const { width, height, scale } = event.data ?? {};
      if (tab === this.tab && tab.devicePreview && tab.device.width === width && tab.device.height === height
        && Number.isFinite(scale) && scale > 0) {
        tab.deviceLayout = event.data;
        if (tab.device.scale === "fit" || this.draft) cx.notify();
      }
      return;
    }
    if (event?.event === "state") {
      this.applyPage(event.data, tab);
      this.syncZoom(tab, cx);
      if (tab === this.tab) {
        this.restoreDesignAnchor(tab);
        this.syncAnnotations(cx, tab);
      } else if (this.tabs.includes(tab)) {
        cx.notify();
      }
    }
    else if (tab !== this.tab) return;
    else if (event?.event === "escape") return this.key({ key: "escape", modifiers: {} }, cx);
    else if (event?.event === "shortcut") {
      if (event.data?.key === "l" && !this.page.inspecting) this.focusAddress();
      else if (event.data?.key === "r" && this.started) this.retry(cx);
      else if (event.data?.key === "t") this.addTab(cx);
      else if (event.data?.key === "w") this.closeTab(this.tab, cx);
      else if (event.data?.key === "back") { if (this.page.canBack) this.command("back", cx); }
      else if (event.data?.key === "forward") { if (this.page.canForward) this.command("forward", cx); }
      else if (event.data?.key === "design") this.toggleDesign(cx);
      else if (event.data?.key === "devtools") return this.toggleDevtools(cx, true);
      else if (event.data?.key === "zoom-in") this.changeZoom(1, cx);
      else if (event.data?.key === "zoom-out") this.changeZoom(-1, cx);
      else if (event.data?.key === "zoom-reset") this.changeZoom(0, cx);
      else if (event.data?.key === "find") return this.openFind(cx);
      else if (event.data?.key === "hard-reload" && this.started) this.hardReload(cx);
      else return;
    } else if (event?.event === "region") return this.captureRegion(event.data?.rect, cx, event.data?.implicit);
    else if (event?.event === "annotation-open" && this.page.inspecting) return this.editPin(event.data?.id, cx, true);
    else if (event?.event === "error") this.page = { ...this.page, error: prettyError(event.data?.error ?? event.data), loading: false };
    else if (event?.event === "selection") {
      const selection = event.data;
      if (selection?.kind === "clear") this.designAnchor = null;
      else if (selection?.kind === "anchor" && this.designAnchor?.tab === tab) {
        const draft = this.draft;
        if (!draft) return;
        if (!selection.element || draft.pin.kind === "region"
          || draft.elements.some(pin => sameElement(pin, { ...selection.element, selectionId: selection.id }))) {
          const prevGeometry = this.designAnchor.geometry;
          this.designAnchor.geometry = draft.geometry = selection;
          if (this.previewSize && this._lastAnchorHeight) {
            const zoom = tab.devicePreview ? this.deviceZoom : undefined;
            const prevVp = prevGeometry?.viewport, nextVp = selection?.viewport, device = tab.device;
            const prevValid = !tab.devicePreview || (prevVp?.width === device.width && prevVp?.height === device.height);
            const nextValid = !tab.devicePreview || (nextVp?.width === device.width && nextVp?.height === device.height);
            const before = prevValid ? noteAnchor(prevGeometry, this.previewSize, this._lastAnchorHeight, zoom, this._lastAnchorWidth) : null;
            const after = nextValid ? noteAnchor(selection, this.previewSize, this._lastAnchorHeight, zoom, this._lastAnchorWidth) : null;
            if (sameAnchor(before, after)) return;
          }
        } else return;
      } else if (selection?.kind === "pick" && this.page.inspecting && !this.page.loading && !this.sending && !this.region && !this.capture) {
        if (selection.url && tab.page.url && selection.url !== tab.page.url) return;
        const pin = makePin(selection, selection.url || this.page.url || this.lastAddress, this.nextPinId());
        if (!pin) return;
        const id = space(), current = this.noteContext(tab, id).draft ?? null;
        if (!current) {
          this.editNote(pin, id, false);
          this.setDesignAnchor(this.noteContext(tab, id).draft, selection);
        } else if (current.pin.kind === "element" && current.pin.url === pin.url) {
          const { elements, note } = readComment(current.input.content(), current.evidence);
          const plain = !(selection.modifiers?.alt ?? selection.alt) && !(selection.modifiers?.shift ?? selection.shift ?? selection.additive);
          if (!plain || !note || !elements.length) this.pickIntoComment(selection, pin, current);
          // Once a comment has text, a plain click elsewhere starts the next comment; this one
          // is saved as its own numbered pin. Shift and Alt still gather elements into it.
          else if (!elements.some(item => sameElement(item, pin))) return this.nextComment(cx, tab, id, current, pin, selection);
          // The page moved its highlight to the click alone: show the whole comment again.
          else tab.annotations = undefined;
        } else if (!this.designAnchor) this.clearDesignPick(cx, tab);
        this.syncAnnotations(cx);
      } else return;
    } else return;
    if (tab === this.tab) cx.notify();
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
    this.saveTabs(tab.owner);
    if (tab === this.tab || this.tabs.includes(tab)) cx.notify();
    cx.spawn(async (cx) => {
      try {
        const next = await browserRequest(tab.id, method, params);
        if (tab.closed || id !== tab.commandId) return;
        if (typeof next?.url === "string") {
          this.applyPage(next, tab);
          this.syncZoom(tab, cx);
        } else if (method === "stop") tab.page.loading = false;
        if (tab === this.tab) {
          if (method === "inspect" && params.enabled && !this.draft) this.focusPreview();
          else if (method === "inspect" || method === "reload") this.focusDraft();
          this.restoreDesignAnchor(tab);
          this.syncAnnotations(cx, tab);
        }
        if (method === "restart" && (!next?.url || next.url === "about:blank") && tab.lastAddress) this.navigateTab(tab, tab.lastAddress, cx);
      } catch (error) {
        if (tab.closed || id !== tab.commandId) return;
        if (method === "inspect") tab.page.inspecting = !params.enabled;
        tab.page = { ...tab.page, error: prettyError(error), loading: false };
      }
      this.saveTabs(tab.owner);
      if (tab === this.tab || this.tabs.includes(tab)) cx.notify();
    });
  }

  toggleDesign(cx) {
    if (this.page.url && !this.page.loading && !this.page.error) {
      const context = this.noteContext();
      if (context.menu === "browser") { context.menu = null; context.picker = false; }
      this.closeFind(cx, false);
      this.command("inspect", cx, { enabled: !this.page.inspecting });
    }
  }

  retry(cx) {
    if (this.editingAddress) this.go(cx, this.addressInput.value(), false);
    else if (!this.page.url || this.page.url === "about:blank") this.go(cx, this.lastAddress, false);
    else if (this.page.error && this.machineFor(this.tab) && loopbackTarget(this.lastAddress)) {
      this.forwards.recheck();
      this.forwards.release(this.tab);
      this.navigateTab(this.tab, this.lastAddress, cx);
    } else this.command("reload", cx);
  }

  hardReload(cx) {
    if (this.editingAddress || !this.page.url || this.page.url === "about:blank") this.retry(cx);
    else this.command("reload", cx, { ignoreCache: true });
  }

  // Device preview lays the page out at 100% so its CSS sizes stay exact.
  zoomFor(tab) {
    return tab.devicePreview || this.unsupported.has("zoom") ? 1 : this.zooms[this.hostKey(tab)] ?? 1;
  }

  syncZoom(tab, cx) {
    const factor = this.zoomFor(tab);
    if (this.unsupported.has("zoom") || !tab.started || (tab.zoom ?? 1) === factor) return;
    tab.zoom = factor;
    cx.spawn(async (cx) => {
      try {
        await browserRequest(tab.id, "zoom", { factor });
        if (tab === this.tab && tab.page.inspecting) {
          tab.annotations = undefined;
          this.syncAnnotations(cx, tab);
        }
      } catch (error) {
        if (tab.zoom === factor) tab.zoom = undefined;
        if (/legacy browser helper/.test(prettyError(error))) this.unsupported.add("zoom");
      }
      if (tab === this.tab) cx.notify();
    });
  }

  changeZoom(step, cx) {
    const host = this.hostKey(this.tab);
    if (!host || this.tab.devicePreview || this.unsupported.has("zoom")) return;
    this.zooms = setZoom(this.zooms, host, stepZoom(this.zooms[host] ?? 1, step));
    saveValue(ZOOM, JSON.stringify(this.zooms));
    for (const context of this.contexts.values()) {
      for (const tab of context.tabs) if (this.hostKey(tab) === host) this.syncZoom(tab, cx);
    }
    cx.notify();
  }

  schemeFor(tab) { return this.schemes[this.hostKey(tab)] ?? "system"; }

  // The engine gets every host's scheme and sets the right one before a page loads, also after a
  // link, a redirect or an agent's navigate. Resolves once the open page has its own.
  syncSchemes(tab, cx) {
    const schemes = this.schemesFor(tab), key = JSON.stringify(schemes);
    if (!tab.started || (tab.schemes ?? "{}") === key) return tab.schemeSync;
    tab.schemes = key;
    return tab.schemeSync = new Promise(resolve => cx.spawn(async (cx) => {
      try {
        await browserRequest(tab.id, "appearance", { schemes });
        tab.schemeError = null;
      } catch (error) {
        if (tab.schemes === key) tab.schemes = undefined;
        tab.schemeError = prettyError(error);
      }
      resolve();
      if (tab === this.tab) cx.notify();
    }));
  }

  changeScheme(host, scheme, cx) {
    if (!host) return;
    this.schemes = setScheme(this.schemes, host, scheme);
    saveValue(APPEARANCE, JSON.stringify(this.schemes));
    for (const context of this.contexts.values()) {
      for (const tab of context.tabs) this.syncSchemes(tab, cx);
    }
    cx.notify();
  }

  // An agent's resize or appearance goes through the person's own controls, so they show it.
  answerAgent({ id, method, args }, tab, cx) {
    const answer = reply => browserRequest(tab.id, "agentReply", { id, ...reply }).catch(() => {});
    cx.spawn(async (cx) => {
      try {
        await (method === "appearance" ? this.agentScheme(tab, args ?? {}, cx) : this.agentResize(tab, args ?? {}, cx));
        answer({});
      } catch (error) {
        answer({ error: prettyError(error) });
      }
    });
  }

  async agentScheme(tab, args, cx) {
    const scheme = String(args.scheme).toLowerCase();
    if (!SCHEMES.includes(scheme)) throw new Error("Use light, dark or system.");
    this.changeScheme(this.hostKey(tab), scheme, cx);
    await this.syncSchemes(tab, cx);
    if (tab.schemeError) throw new Error(tab.schemeError);
  }

  async agentResize(tab, { preset, width, height }, cx) {
    let device = tab.device;
    const reset = String(preset).toLowerCase() === "reset";
    const oneSide = Number.isFinite(Number(preset ?? NaN)) || (preset === undefined && (width === undefined) !== (height === undefined));
    if (oneSide) throw new Error("Give a width and a height, such as kavex browser resize 390 844.");
    if (preset !== undefined && !reset) {
      const entry = devicePreset(preset);
      if (!entry) throw new Error(`Unknown size ${JSON.stringify(preset)}. Use a width and height, mobile, tablet, reset or one of ${DEVICES.map(item => item.id).join(", ")}.`);
      const { id, name: _name, width: presetWidth, height: presetHeight, ...profile } = entry;
      device = { ...device, ...profile, preset: id, ...(id === "responsive" ? {} : { width: presetWidth, height: presetHeight }) };
    } else if (preset === undefined) {
      const [w, h] = [width, height].map(value => Math.round(Number(String(value ?? "").trim() || NaN)));
      if (!Number.isFinite(w) || !Number.isFinite(h)) throw new Error("Give a width and height in CSS pixels, a preset, or reset.");
      if (Math.min(w, h) < MIN_SIDE || Math.max(w, h) > MAX_SIDE) {
        throw new Error(`${w} × ${h} is out of range. Width and height can each be ${MIN_SIDE} to ${MAX_SIDE} CSS pixels.`);
      }
      const { width: _w, height: _h, ...responsive } = RESPONSIVE;
      device = { ...device, ...(device.preset === "responsive" ? {} : responsive), preset: "responsive", width: w, height: h };
    }
    if (tab === this.tab) this.deviceMenu = this.deviceDrag = null;
    tab.devicePreview = !reset;
    tab.device = tab.devicePreview ? { ...device, rotated: false } : { ...device, xray: false, rulers: false };
    tab.deviceLayout = null;
    if (tab === this.tab) this.refreshDeviceInputs();
    this.syncZoom(tab, cx);
    await this.syncDevice(tab, cx);
    if (tab.deviceError) throw new Error(tab.deviceError);
  }

  get canFind() {
    return this.started && !this.page.inspecting && !this.page.error && Boolean(zoomHost(this.page.url)) && !this.unsupported.has("find");
  }

  openFind(cx) {
    if (!this.canFind) return;
    if (this.find?.tab !== this.tab) this.find = { tab: this.tab, matches: null, active: 0, searched: false };
    const select = () => {
      this.findInput.focus();
      this.findInput.set_selected_range({ start: 0, end: this.findInput.value().length });
    };
    select();
    cx.timer.after(0, () => { if (this.find?.tab === this.tab) select(); });
    if (this.findInput.value() && !this.find.searched) this.runFind(0, cx);
    cx.notify();
  }

  closeFind(cx, focus = true) {
    const find = this.find;
    if (!find) return;
    this.find = null;
    this.findSeq++;
    if (find.searched && !find.tab.closed) browserRequest(find.tab.id, "find", { clear: true }).catch(() => {});
    if (focus && find.tab === this.tab) this.focusPreview();
    cx.notify();
  }

  searchSoon(cx) {
    if (!this.find) return;
    const token = ++this.findSeq;
    cx.timer.after(120, (cx) => { if (token === this.findSeq) this.runFind(0, cx); });
  }

  runFind(step, cx) {
    const find = this.find, query = this.findInput.value();
    if (!find || find.tab !== this.tab) return;
    const token = ++this.findSeq;
    if (!query && !find.searched) {
      find.matches = null;
      return cx.notify();
    }
    find.searched = Boolean(query);
    cx.spawn(async (cx) => {
      try {
        const result = await browserRequest(find.tab.id, "find", query ? { query, step } : { clear: true });
        if (token !== this.findSeq || this.find !== find) return;
        Object.assign(find, { matches: query ? Number(result?.matches) || 0 : null, active: Number(result?.active) || 0,
          capped: result?.capped === true, error: null });
      } catch (error) {
        if (token !== this.findSeq || this.find !== find) return;
        if (/legacy browser helper/.test(prettyError(error))) {
          this.unsupported.add("find");
          this.find = null;
        } else find.error = prettyError(error);
      }
      cx.notify();
    });
  }

  // The host's last call for this copy (`close` is that hook's name): give the forwards back.
  close() {
    this.forwards.closeAll();
  }

  closePanel(cx) {
    this.cancelRegion();
    this.deviceDrag = null;
    this.closeDevtools(this.tab, cx);
    this.handle.focus();
    const p = props();
    if (p?.overlay) run("overlay.close", { id: p.overlay });
    else if (p?.pane) run("pane.close", { pane: p.pane });
    else if (p?.browserTab) run("tab.close");
    else run("layout.hide", { id: "panel" });
    cx.notify();
  }

  // A closed space's tabs give their forwards back, once its machine's layout has loaded to tell.
  releaseClosedSpaces() {
    const live = new Set(spaces().map(item => item.id));
    const ready = new Set((herdr.machines?.() ?? []).filter(item => item.layout === "ready").map(item => item.name));
    for (const context of this.contexts.values()) {
      if (!live.has(context.space) && ready.has(machineOf(context.space, []))) for (const tab of context.tabs) this.forwards.release(tab);
    }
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
    draft.tokenKey = tokenKey(input.tokens());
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
    const notes = this.pins(id, tab).filter(pin => this.pinBelongs(pin, tab) && pin.url === tab.page.url);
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
    const url = tab.page.url, id = this.currentSpace(), draft = this.noteContext(tab, id).draft ?? null;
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

  claimLegacyPins(id) {
    const pins = this.storedPins(id);
    if (pins.some(pin => !pin.delivery?.owner)) {
      this.writePins(id, pins.map(pin => pin.delivery?.owner ? pin
        : { ...pin, delivery: { ...pin.delivery, owner: this.owner } }));
    }
  }

  // A note shows only in the tab it was made in. When that tab is gone (closed, or not the one
  // reopened after a restart), its notes move to the owner's current tab, numbers and recipient
  // kept, and are marked `moved`: they wait to be assigned there (which clears it) before they
  // can be sent, as terminal addresses can change across a restart.
  adoptNotes(context = this.contexts.get(this.owner)) {
    if (!context) return;
    const into = context.key === this.owner ? this.tab : context.tab;
    const scopes = new Set(context.tabs.filter(tab => !tab.closed).map(tab => tab.noteScope));
    const pins = this.storedPins(context.space);
    const moved = pins.filter(pin => pin.delivery?.owner === context.key && !scopes.has(pin.delivery?.tab)
      && !this.pendingPins.has(pin));
    if (!moved.length || !into || into.closed) return;
    // In place: an open draft keeps pointing at its note.
    for (const pin of moved) pin.delivery = { ...pin.delivery, tab: into.noteScope, moved: true };
    this.writePins(context.space, pins);
  }

  pins(id = this.currentSpace(), tab = this.tab) {
    let liveOwners;
    const visible = pin => {
      if (pin.delivery?.owner && pin.delivery.owner !== tab.owner) {
        if (this.pendingPins.has(pin)) return false;
        // Closing a terminal must not strand its notes. They remain recoverable
        // in the same space, with explicit reassignment before they can be sent.
        liveOwners ??= new Set([...terminals().map(item => item.address), ...panes().map(item => item.terminal),
          ...spaces().flatMap(item => (item.tabs ?? []).map(tab => tab.id))]);
        try { return !liveOwners.has(JSON.parse(pin.delivery.owner)[1]); } catch { return false; }
      }
      return pin.delivery?.tab === tab.noteScope;
    };
    if (this._frame && id === this._frame.id && tab === this._frame.tab) {
      if (!this._frame.pins) {
        this._frame.pins = this.storedPins(id).filter(visible);
      }
      return this._frame.pins;
    }
    // A saved note with no live owner can be recovered, never sent by default.
    return this.storedPins(id).filter(visible);
  }

  pinBelongs(pin, tab) {
    return pin.delivery?.owner === tab.owner && pin.delivery?.tab === tab.noteScope;
  }

  pinMatches(pin, tab, target) {
    return Boolean(target && this.pinBelongs(pin, tab) && !pin.delivery.moved && pin.delivery.target?.address === target.address);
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
        if (capture !== this.capture || !this.ownsSelection(tab) || space() !== capture.space) return;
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

  fitNoteRows(draft) {
    const height = (this.previewSize?.height ?? Infinity) / herdr.settings().zoom;
    // Keep a third line in short text-only previews. References also
    // need room for file errors and spacing above the footer.
    const reserved = NOTE_FOOTER + 2 * NOTE_PAD + (draft.filePaths.length ? 36 : 16);
    const room = height - reserved;
    draft.fileRows = Math.min(draft.filePaths.length, 3, Math.max(1, Math.floor((room - 2 * NOTE_LINE) / FILE_ROW)));
    const rows = Math.max(2, Math.min(NOTE_ROWS, Math.floor((room - draft.fileRows * FILE_ROW) / NOTE_LINE)));
    if (rows === draft.maxRows) return;
    draft.maxRows = rows;
    draft.input.set_auto_grow(1, rows);
  }

  updateFiles(draft, paths, cx) {
    if (this.draft !== draft || !this.ownsSelection(this.tab) || draft.space !== space()) return;
    const files = localPaths(paths);
    draft.fileError = files.length > MAX_FILES ? `Drop fewer files. Each note can reference up to ${MAX_FILES} paths.` : "";
    if (!draft.fileError) draft.filePaths = files;
    this.fitNoteRows(draft);
    draft.input.focus();
    cx.notify();
  }

  editNote(pin, id, editing) {
    const tab = this.tab, context = this.noteContext(tab, id);
    context.reviewing = false;
    context.picker = false;
    context.menu = null;
    context.feedback = null;
    const input = TextareaState.new({ placeholder: "Describe the change" });
    const evidence = new Map(evidenceFor(pin).map(item => [item.id, item]));
    const draft = context.draft = { pin, space: id, editing, input, evidence, tokenKey: "", filePaths: localPaths(pin.filePaths),
      get elements() {
        const elements = [], seen = new Set();
        for (const { token } of input.tokens()) {
          const item = evidence.get(token.id);
          if (item && !seen.has(item.id)) { elements.push(item); seen.add(item.id); }
        }
        return elements;
      } };
    this.fitNoteRows(draft);
    seedComment(input, pin, evidence);
    draft.tokenKey = tokenKey(input.tokens());
    input.on("change", (_e, cx) => {
      if (this.tab === tab && this.draft === draft) {
        const tokens = input.tokens(), nextKey = tokenKey(tokens);
        if (nextKey !== draft.tokenKey) {
          draft.tokenKey = nextKey;
          if (pin.kind === "element" && !tokens.some(span => evidence.has(span.token.id))) {
            draft.geometry = null;
            this.designAnchor = null;
          }
          this.syncAnnotations(cx);
        }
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
      if (!fromPage || previous.pin === target) return;
      if (previous.editing) {
        // Another pin while one is open: keep the open one's edit, then show this one. An edit
        // that couldn't be saved (no text, or no element left) leaves the saved note as it was.
        const { note, elements } = this.draftPin();
        if (note && (previous.pin.kind !== "element" || elements.length)
          && this.storedPins(previous.space).includes(previous.pin)) {
          this.savePin(cx, cx => this.openPin(id, cx));
          return;
        }
      } else if (previous.filePaths.length || readComment(previous.input.content(), previous.evidence).note) return;
      previous.input.release?.();
    }
    this.openPin(id, cx);
  }

  nextComment(cx, tab, id, current, pin, selection) {
    const context = this.noteContext(tab, id);
    if (!current.editing && this.storedPins(id).length >= MAX_PINS) {
      context.feedback = { error: true, text: `The queue holds ${MAX_PINS} notes. Send or remove one to start another.` };
      // The page moved its highlight to the click: show this comment's again.
      tab.annotations = undefined;
      this.syncAnnotations(cx, tab);
      cx.notify();
      return;
    }
    this.savePin(cx, cx => {
      this.editNote(pin, id, false);
      this.setDesignAnchor(context.draft, selection);
      this.syncAnnotations(cx);
      cx.notify();
    });
  }

  openPin(id, cx) {
    const target = this.pins().find(pin => pin.id === id);
    if (!target) return;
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

  draftPin(content = draftContent(this.draft)) {
    const { pin, evidence } = this.draft;
    const { runs, elements, note } = readComment(content, evidence);
    const normalized = elements.map(({ elements: _elements, delivery: _delivery, number: _number, note: _note,
      commentRich: _commentRich, filePaths: _filePaths, ...element }) => element);
    const filed = { ...pin, note, filePaths: content.filePaths };
    if (pin.kind !== "element") return filed;
    return { ...filed, ...normalized[0], id: pin.id, commentRich: runs, elements: normalized };
  }

  prepareFiling(tab, id, draft, note) {
    if (note.kind !== "element") return { note };
    const selected = elementRefs(note.elements), key = selectionKey(selected);
    const filed = (image) => withFilingScreenshot(note, image);
    if (draft.editing && key === selectionKey(elementRefs(evidenceFor(draft.pin)))) {
      return { note: filed(filingScreenshot(draft.pin)) };
    }
    const { filingRevision } = tab, { url } = note;
    const current = () => this.ownsSelection(tab) && !tab.closed && space() === id && tab.filingRevision === filingRevision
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

  cancelNote(cx, draft = this.draft) {
    const context = this.noteContext();
    if (!draft || context.draft !== draft || !this.ownsSelection(this.tab)) return;
    this.clearDesignPick(cx);
    draft.input.release?.();
    context.filing = false;
    context.draft = null;
    context.menu = null;
    context.picker = context.reviewing = false;
    if (!context.sending) context.feedback = null;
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

  // `then`: what to show once the note is saved, instead of closing it (another pin).
  savePin(cx, then) {
    if (this.draft?.space !== space() || this.sending) return;
    const tab = this.tab, draft = this.draft, context = this.noteContext();
    const { pin, space: id, editing } = draft, pins = this.storedPins(id);
    if (editing ? !pins.includes(pin) : pins.length >= MAX_PINS) return;
    const content = draftContent(draft), note = this.draftPin(content), snapshot = JSON.stringify(content);
    if (pin.kind === "element" && !note.elements.length) return;
    if (!editing) {
      const target = this.recipient();
      if (target && !context.target) context.target = targetFor(target);
      note.delivery = { owner: tab.owner, tab: tab.noteScope, target: context.target ?? null };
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
      if (!tab.closed && JSON.stringify(draftContent(draft)) !== snapshot) {
        draft.pin = filed;
        draft.editing = true;
        context.feedback = { text: "Note queued. Your newer edit is still a draft." };
      } else if (this.ownsSelection(tab) && space() === id) {
        if (!then) return this.cancelNote(cx);
        // Not cancelNote: its page clear could land after the next pin's highlight.
        draft.input.release?.();
        context.draft = null;
        context.menu = null;
        then(cx);
      } else {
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
        // Escape can discard this draft and start another save while capture is pending.
        if (context.draft !== draft) return;
        context.filing = false;
        commit(filing.current() ? filed : withFilingScreenshot(note, null), cx);
      } finally {
        if (context.draft === draft) context.filing = false;
        if (tab.closed) context.draft?.input.release?.();
        if (this.ownsSelection(tab) && space() === id) this.syncAnnotations(cx);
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
    if (!this.ownsSelection(tab) || id !== space() || draft !== this.draft || !readComment(draft.input.content(), draft.evidence).note) return;
    draft.fileError = "";
    if (this.batchEdits) this.savePin(cx);
    else this.sendDraft(cx, tab, id, target, draft);
  }

  removePin(id, cx) {
    const current = space(), pin = this.pins().find((pin) => pin.id === id);
    if (!pin) return;
    this.writePins(current, this.storedPins(current).filter((item) => item !== pin));
    const context = this.noteContext();
    if (context.onlyPin === id) context.onlyPin = null;
    if (context.draft?.pin.id === id) return this.cancelNote(cx);
    if (context.menu === "queue" && !this.pins(current).length) {
      context.menu = null;
      context.picker = false;
      context.reviewing = false;
    }
    this.syncAnnotations(cx);
    cx.notify();
  }

  onlyPinId(id = this.currentSpace(), tab = this.tab) { return this.noteContext(tab, id).onlyPin ?? null; }

  selectPin(id, cx) {
    const context = this.noteContext();
    context.onlyPin = id;
    context.reviewing = false;
    cx.notify();
  }

  batch(id = this.currentSpace(), tab = this.tab) {
    const chosen = this.onlyPinId(id, tab), pins = this.pins(id, tab);
    return chosen ? pins.filter((pin) => pin.id === chosen) : pins;
  }

  copyDraft(cx, notes) {
    if (!notes.length) return;
    const note = notes[0];
    cx.write_to_clipboard(notes.length === 1 && note.kind === "element" && note.elements?.length === 0
      ? note.note : noteMessage(notes, { session: this.tab.session }));
    notify({ title: "Draft copied. Nothing was sent.", level: "success" });
    cx.notify();
  }

  recipients(id = this.currentSpace()) {
    if (this._frame && id === this._frame.id) {
      if (!this._frame.recipients) {
        const list = agents();
        const selected = selectedTerminal() || list.find((agent) => agent.focused)?.address;
        this._frame.recipients = eligibleRecipients(list, id, selected);
      }
      return this._frame.recipients;
    }
    const list = agents();
    const selected = selectedTerminal() || list.find((agent) => agent.focused)?.address;
    return eligibleRecipients(list, id, selected);
  }

  recipient(all = this.recipients(), id = this.currentSpace(), tab = this.tab) {
    const context = this.noteContext(tab, id);
    return context.target ? all.find(item => item.address === context.target.address) ?? null : all[0] ?? null;
  }

  chooseRecipient(cx, tab, id, address) {
    if (!this.ownsSelection(tab) || space() !== id || this.sending) return;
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
    if (!this.ownsSelection(tab) || space() !== id || this.sending || !target || !notes.length
      || this.recipient()?.address !== target.address || !notes.every((pin) => this.pins().includes(pin))) return;
    const delivery = { owner: tab.owner, tab: tab.noteScope, target: targetFor(target) };
    this.writePins(id, this.storedPins(id).map((pin) => notes.includes(pin) ? { ...pin, delivery } : pin));
    this.saveTabs();
    this.syncAnnotations(cx);
    cx.notify();
  }

  sendDraft(cx, tab, id, target, draft) {
    if (!this.ownsSelection(tab) || space() !== id || this.draft !== draft || this.noteContext(tab, id).picker) return;
    const content = draftContent(draft), note = this.draftPin(content);
    if (!note.note || (note.kind === "element" && !note.elements.length)) return;
    this.send(cx, tab, id, target, [note], draft.editing ? [draft.pin] : [], { draft, snapshot: JSON.stringify(content) });
  }

  send(cx, tab, id, target, notes, queued, compose) {
    if (!this.ownsSelection(tab) || space() !== id || !target || !notes.length) return;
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
          if (context.draft !== compose.draft) {
            context.feedback = null;
            return;
          }
          if (filing.current && !filing.current()) throw new Error("The preview changed before the note could be sent. The draft was kept.");
          notes = [filed];
        }
        const wait = typeof cx?.timer?.after === "function"
          ? (ms) => new Promise((resolve) => cx.timer.after(ms, () => resolve()))
          : undefined;
        if (compose) {
          compose.draft.submitting = true;
          cx.notify();
        }
        const deliveryOptions = {
          ...(wait ? { wait } : {}),
          ...(tab.session ? { session: tab.session } : {}),
        };
        await submitBrowserNotes(recipient, notes, Object.keys(deliveryOptions).length ? deliveryOptions : undefined);
        if (queued.length) {
          const left = this.storedPins(id).filter((note) => !queued.includes(note));
          this.writePins(id, left);
          if (context.onlyPin && !left.some((note) => note.id === context.onlyPin)) context.onlyPin = null;
          if (context.menu === "queue" && !this.pins(id, tab).length) {
            context.menu = null;
            context.picker = false;
          }
        }
        let newerEdit = false;
        if (compose && context.draft === compose.draft) {
          newerEdit = JSON.stringify(draftContent(compose.draft)) !== compose.snapshot;
          if (!newerEdit && this.ownsSelection(tab) && space() === id && this.designAnchor?.pin === compose.draft.pin.id) {
            this.clearDesignPick(cx);
          }
          if (newerEdit) context.draft.editing = false;
          else {
            context.draft.input.release?.();
            context.draft = null;
            if (this.ownsSelection(tab) && space() === id) this.focusPreview();
          }
        }
        context.reviewing = false;
        const text = `${notes.length === 1 ? "Note" : `${notes.length} notes`} sent to ${name}.`;
        context.feedback = { text: newerEdit ? `${text} Your newer edit is still a draft.` : text };
        notify({ title: text, level: "success" });
      } catch (error) {
        context.feedback = { error: true, text: `Couldn't send to ${name}. ${prettyError(error)}` };
      } finally {
        if (compose) compose.draft.submitting = false;
        for (const pin of queued) this.pendingPins.delete(pin);
        context.sending = false;
        if (tab.closed) {
          context.draft?.input.release?.();
          // Notes its tab couldn't send go to the tab that took its place.
          this.adoptNotes(this.contexts.get(tab.owner));
        }
        if (this.ownsSelection(tab) && space() === id) this.syncAnnotations(cx);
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
    const mac = window()?.platform === "macos";
    const cmd = mac ? e.modifiers?.platform : e.modifiers?.control;
    const shortcut = cmd && !e.modifiers?.shift && !e.modifiers?.alt;
    const key = e.key.toLowerCase();
    if ((key === "f12" && !e.modifiers?.shift && !e.modifiers?.alt && !e.modifiers?.control && !e.modifiers?.platform)
      || (key === "i" && (cmd || e.modifiers?.control) && e.modifiers?.shift && !e.modifiers?.alt)
      || (mac && key === "i" && e.modifiers?.platform && e.modifiers?.alt && !e.modifiers?.shift && !e.modifiers?.control)) {
      if (this.devtoolsDisabled) return;
      this.toggleDevtools(cx, true);
    }
    else if (cmd && e.modifiers?.shift && !e.modifiers?.alt && key === "d") this.toggleDesign(cx);
    else if (shortcut && key === "l" && !this.page.inspecting) this.focusAddress();
    else if (shortcut && key === "r" && this.started) this.retry(cx);
    else if (shortcut && key === "t") this.addTab(cx);
    else if (shortcut && key === "w") this.closeTab(this.tab, cx);
    else if (shortcut && key === "[") { if (this.page.canBack) this.command("back", cx); }
    else if (shortcut && key === "]") { if (this.page.canForward) this.command("forward", cx); }
    else if (cmd && !e.modifiers?.alt && (key === "=" || key === "+")) this.changeZoom(1, cx);
    else if (shortcut && key === "-") this.changeZoom(-1, cx);
    else if (shortcut && key === "0") this.changeZoom(0, cx);
    else if (shortcut && key === "f") this.openFind(cx);
    else if (cmd && e.modifiers?.shift && !e.modifiers?.alt && key === "r" && this.started) this.hardReload(cx);
    else if (e.key === "escape") {
      const context = this.noteContext();
      if (this.deviceDrag || this.dockDrag) this.deviceDrag = this.dockDrag = null;
      else if (this.deviceMenu) this.closeDeviceMenu(cx, true);
      else if (context.picker) {
        context.picker = false;
        if (context.menu === "browser") this.browserMenuFocus.focus();
      }
      else if (context.menu === "browser") this.dismissChromeMenu(cx);
      else if (context.menu) {
        cx.stop_propagation?.();
        return this.annotationMenu(context.menu, cx);
      }
      else if (this.addressFocused && !this.page.inspecting) { this.displayAddress(this.tab.displayedAddress); this.focusPreview(); }
      else if (this.find) this.closeFind(cx);
      else if (this.draft) {
        cx.stop_propagation?.();
        return this.cancelNote(cx);
      } else if (this.diagnostic && this.page.inspecting) this.diagnostic = null;
      else if (this.region || this.capture) this.cancelRegion();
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

  // A tab per page, +; then Device preview and DevTools while they're on (Browser options has them
  // otherwise), Browser options, expand, and the side-panel button that hides the Browser.
  tabStrip(k) {
    const host = props(), dock = !host?.pane && !host?.browserTab && !host?.overlay && findNode(layout(), "panel");
    const panelMax = dock?.max ?? 1200;
    const panelWidth = dock?.size?.px ?? 680, expanded = panelWidth >= panelMax;
    const narrow = this.narrowChrome, design = this.page.inspecting;
    const tabWidth = narrow ? 112 : 160, strip = { count: this.tabs.length, tab: tabWidth, gap: 2, width: this.stripWidth ?? Infinity };
    // The selected tab comes into view when it changes (or the strip does); then the wheel is free.
    const shown = [this.tab.id, strip.count, tabWidth, strip.width].join();
    if (shown !== this.stripShown) {
      this.stripShown = shown;
      this.stripX = stripScroll(this.stripX ?? 0, { ...strip, show: this.tabs.indexOf(this.tab) });
    }
    const expand = (cx) => {
      if (host?.pane) run("pane.zoom", { pane: host.pane });
      else if (dock) {
        if (!expanded) this.panelRestoreWidth = panelWidth;
        const restore = this.panelRestoreWidth ?? 680;
        const smaller = restore < panelMax ? restore : dock.min ?? 330;
        run("layout.resize", { id: dock.id, px: expanded ? smaller : panelMax });
      }
      cx.notify();
    };
    return h_flex().id("browser-tabs").h(34).flex_none().min_w(0).px(8).pt(6).gap(2).items_center()
      .child(h_flex().id("browser-tab-scroll").w(this.tabs.length * (tabWidth + 2) - 2).min_w(0).h_full()
        .items_center().overflow_hidden()
        .on_size_change(({ width }, cx) => { if (width !== this.stripWidth) { this.stripWidth = width; cx.notify(); } })
        .on_scroll_wheel(({ delta }, cx) => {
          const next = stripScroll(this.stripX, { ...strip, by: -(delta.x || delta.y) });
          if (next !== this.stripX) { this.stripX = next; cx.notify(); }
        })
        .child(h_flex().h_full().flex_none().items_center().gap(2).ml(-this.stripX).children(this.tabs.map((tab) => {
          const loading = Boolean(tab.page.loading), remote = this.forwards.remote(tab, tab.page.url);
          const named = cleanText(tab.page.title, 120);
          const title = (remote && named ? `${named} · ${remote.machine}` : named)
            || (remote ? `${remote.machine} · ${remote.url.replace(/^https?:\/\//i, "")}` : tab.lastAddress) || (loading ? "Loading…" : "New tab");
          const selected = tab === this.tab;
          return h_flex().id("browser-tab-frame-" + tab.id).w(tabWidth).h(28).flex_none().pr(3).items_center().rounded(9)
            .when(selected, el => el.bg(k.pill)).when(!selected, el => el.hover(style => style.bg(k.card)))
            .on_hover((over, cx) => {
              const next = over ? tab.id : this.hoverTab === tab.id ? null : this.hoverTab;
              if (next !== this.hoverTab) { this.hoverTab = next; cx.notify(); }
            })
            // The helper reports no favicons, so the globe stands in for one; while loading, spin in place.
            .child(h_flex().id("browser-tab-" + tab.id).role("button").accessibility_label(title).tooltip(loading ? `${title} · Loading…` : title)
              .flex_1().min_w(0).h_full().pl(10).gap(7).items_center().text_color(selected ? k.foreground : k.text_secondary)
              .cursor_pointer().on_click((_event, cx) => this.selectTab(tab, cx))
              .child(loading
                ? h_flex().id("browser-tab-loading-" + tab.id).size(16).flex_none().items_center().justify_center()
                  .child(spinner(k, 14, selected ? k.accent : k.text_secondary))
                : icon(hero("globe-alt")).text_color(k.text_faint))
              .child(div().min_w(0).truncate().child(title)))
            // Always laid out, so the title doesn't shift; shown on the current tab and under the pointer.
            .child(iconControl(k, "browser-tab-close-" + tab.id, "Close " + title, hero("x-mark"), cx => this.closeTab(tab, cx), { size: 22 })
              .when(!selected && this.hoverTab !== tab.id, el => el.invisible()));
        }))))
      .child(iconControl(k, "browser-new-tab", "New tab", hero("plus"), cx => this.addTab(cx)))
      .child(div().flex_1().min_w(0))
      .when(!design && this.tab.devicePreview, row => row.child(iconControl(k, "browser-device", deviceLabel(this.tab), kx("phone"),
        cx => this.toggleDevice(cx), { active: true, disabled: !this.started })))
      .when(!design && Boolean(this.tab.devtoolsWanted), row => row.child(iconControl(k, "browser-devtools", devtoolsLabel(this.tab),
        kx("term"), cx => this.toggleDevtools(cx), { active: true, disabled: this.devtoolsDisabled })))
      .when(!design, row => row
        .child(iconControl(k, "browser-overflow", "Browser options", hero("ellipsis-horizontal"),
          cx => this.toggleBrowserMenu(cx), { active: this.noteContext().menu === "browser", focus: this.browserOptionsFocus }))
        .child(div().w(1).h(18).mx(4).flex_none().bg(k.border)))
      .when(Boolean(dock || host?.pane), row => row.child(iconControl(k, "browser-expand", expanded ? "Restore browser panel width"
        : host?.pane ? "Toggle browser pane zoom" : "Expand browser panel", expanded ? BROWSER_ICONS + "restore.svg" : kx("zoom"), expand)))
      .child(iconControl(k, "browser-close", "Close Browser", kx("panelr"), cx => this.closePanel(cx)));
  }

  toggleDevice(cx) {
    const tab = this.tab;
    tab.devicePreview = !tab.devicePreview;
    if (!tab.devicePreview) tab.device = { ...tab.device, xray: false, rulers: false };
    tab.deviceLayout = null;
    this.deviceMenu = this.deviceDrag = null;
    this.dismissChromeMenu(cx);
    this.syncDevice(tab, cx);
    this.syncZoom(tab, cx);
  }

  restoreDevice(tab, cx) {
    if (tab.devicePreview && !tab.deviceRequested) this.syncDevice(tab, cx);
  }

  syncDevice(tab, cx) {
    tab.deviceRequested = true;
    tab.deviceDirty = true;
    tab.deviceError = null;
    this.saveTabs(tab.owner);
    cx.notify();
    if (tab.devicePending) return tab.deviceSync;
    tab.devicePending = true;
    return tab.deviceSync = new Promise(resolve => cx.spawn(async cx => {
      // Repeated edits send the latest complete settings in order. A slow
      // enable cannot land after a later disable or reapply an older preset.
      while (tab.deviceDirty && !tab.closed) {
        tab.deviceDirty = false;
        const { rotated, ...options } = tab.device;
        try {
          await browserRequest(tab.id, "emulation", tab.devicePreview ? { enabled: true, ...options } : { enabled: false });
        } catch (error) {
          if (!tab.deviceDirty && !tab.closed) tab.deviceError = prettyError(error);
        }
      }
      tab.devicePending = false;
      resolve();
      if (tab === this.tab) cx.notify();
    }));
  }

  refreshDeviceInputs() {
    for (const axis of ["width", "height"]) {
      const value = String(this.tab.device[axis]);
      if (this.deviceInputs[axis].value() !== value) this.deviceInputs[axis].set_value(value);
    }
  }

  commitDeviceDimension(axis, cx) {
    const tab = this.tab;
    const value = cssDimension(this.deviceInputs[axis].value());
    if (!tab.devicePreview || tab.device.preset !== "responsive" || value === null || tab.device[axis] === value) {
      this.refreshDeviceInputs();
      return;
    }
    this.changeDevice({ [axis]: value }, cx);
  }

  changeDevice(options, cx) {
    const tab = this.tab;
    if (["width", "height", "scale"].some(key => key in options && options[key] !== tab.device[key])) tab.deviceLayout = null;
    tab.device = { ...tab.device, ...options };
    this.refreshDeviceInputs();
    this.syncDevice(tab, cx);
  }

  pickDevice(entry, cx) {
    const { id, name, width, height, ...profile } = entry;
    const current = this.tab.device;
    this.closeDeviceMenu(cx, true);
    if (id === current.preset) return;
    const dimensions = id === "responsive" ? { width: current.width, height: current.height }
      : current.rotated ? { width: height, height: width } : { width, height };
    this.changeDevice({ ...profile, ...dimensions, preset: id }, cx);
  }

  toggleDeviceMenu(menu, cx) {
    if (this.deviceMenu === menu) return this.closeDeviceMenu(cx, true);
    this.dismissChromeMenu(cx);
    this.deviceMenu = menu;
    cx.notify();
    cx.timer.after(0, () => { if (this.deviceMenu === menu) this.deviceMenuFocus.focus(); });
  }

  closeDeviceMenu(cx, focus = false) {
    if (!this.deviceMenu) return;
    const menu = this.deviceMenu;
    this.deviceMenu = null;
    if (focus) this.deviceTriggerFocus[menu].focus();
    cx.notify();
  }

  get devtoolsSurface() { return this.tab.devtoolsWanted ? this.tab.devtoolsSurface : null; }
  get devtoolsDisabled() { return !this.tab.devtoolsWanted && (!this.started || !this.page.url || this.page.url === "about:blank" || Boolean(this.page.error)); }

  toggleDevtools(cx, keyboard = false) {
    if (this.devtoolsDisabled) return;
    const tab = this.tab;
    this.closeDeviceMenu(cx);
    this.dismissChromeMenu(cx);
    if (tab.devtoolsWanted) {
      this.closeDevtools(tab, cx);
      if (keyboard) cx.timer.after(0, () => { if (tab === this.tab) this.focusPreview(); });
      return;
    }
    tab.devtoolsError = null;
    tab.devtoolsWanted = true;
    tab.devtoolsFocus = keyboard;
    this.syncDevtools(tab, cx);
  }

  closeDevtools(tab, cx) {
    this.dockDrag = null;
    tab.devtoolsWanted = false;
    tab.devtoolsFocus = false;
    tab.devtoolsError = null;
    this.syncDevtools(tab, cx);
  }

  syncDevtools(tab, cx) {
    cx.notify();
    if (tab.devtoolsPending || Boolean(tab.devtoolsWanted) === Boolean(tab.devtoolsSurface)) return;
    tab.devtoolsPending = tab.devtoolsWanted ? "open" : "close";
    cx.spawn(async cx => {
      while (!tab.closed && Boolean(tab.devtoolsWanted) !== Boolean(tab.devtoolsSurface)) {
        if (tab.devtoolsWanted) {
          tab.devtoolsPending = "open";
          try {
            // The dock has this fixed width and fills the measured body height.
            // Once mounted, BrowserSurface owns subsequent viewport and scale updates.
            const width = this.toolsWidth, height = this.bodyHeight;
            const viewport = tab === this.tab && [this.bodyWidth, width, height].every(side => Number.isFinite(side) && side > 0)
              ? { width: Math.max(1, Math.round(width)), height: Math.max(1, Math.round(height)) }
              : undefined;
            const { surfaceId } = await browserRequest(tab.id, "devtoolsOpen", viewport);
            if (tab.closed) break;
            if (typeof surfaceId !== "string" || !surfaceId || surfaceId === tab.id) throw new Error("Couldn't open the DevTools surface.");
            tab.devtoolsSurface = surfaceId;
            if (tab.devtoolsWanted && tab.devtoolsFocus && tab === this.tab) {
              cx.timer.after(0, () => { if (tab === this.tab && this.devtoolsSurface === surfaceId) browserFocus(surfaceId); });
            }
            tab.devtoolsFocus = false;
          } catch (error) {
            if (tab.devtoolsWanted && !tab.closed) tab.devtoolsError = prettyError(error);
            tab.devtoolsWanted = false;
            tab.devtoolsFocus = false;
            if (tab === this.tab) this.dockDrag = null;
          }
        } else {
          tab.devtoolsPending = "close";
          try { await browserRequest(tab.id, "devtoolsClose"); }
          catch (error) { if (tab === this.tab && !tab.closed) tab.devtoolsError = prettyError(error); }
          tab.devtoolsSurface = null;
        }
        if (tab === this.tab) cx.notify();
      }
      tab.devtoolsPending = null;
    });
  }

  toggleConsole(cx) {
    this.dismissChromeMenu(cx);
    if (this.diagnostic !== "console") this.diagnose("console", cx);
    else { this.diagnostic = null; cx.notify(); }
  }

  toggleBrowserMenu(cx) {
    this.closeDeviceMenu(cx);
    const context = this.noteContext();
    if (context.menu === "browser") return this.dismissChromeMenu(cx);
    this.annotationMenu("browser", cx);
    cx.timer.after(0, () => {
      if (context === this.noteContext() && context.menu === "browser") this.browserMenuFocus.focus();
    });
  }

  // Any tab's download shows on the card until it's done, unless another is still going. A finished
  // card hides by itself.
  downloaded(download, cx) {
    if (!Number.isFinite(download?.id)) return;
    const card = this.downloadCard;
    if (!card || card.id === download.id || card.state !== "downloading" || download.state !== "downloading") {
      this.downloadCard = download;
      if (download.state !== "downloading") cx.timer.after(DOWNLOAD_SHOWN[download.state] ?? 8000, (cx) => {
        if (this.downloadCard === download) { this.downloadCard = null; cx.notify(); }
      });
    }
    if (this.downloadList) {
      const at = this.downloadList.findIndex(d => d.id === download.id);
      if (at >= 0) this.downloadList[at] = download;
      else this.downloadList.unshift(download);
    }
    cx.notify();
  }

  showDownloads(cx) {
    const tab = this.tab;
    this.downloadList = null;
    this.annotationMenu("downloads", cx);
    cx.spawn(async (cx) => {
      try {
        const list = await browserRequest(tab.id, "downloads");
        this.downloadList = Array.isArray(list) ? list : [];
      } catch {
        this.downloadList = [];
      }
      cx.notify();
    });
  }

  downloadAction(download, action, cx) {
    const tab = this.tab;
    cx.spawn(async () => {
      try {
        await browserRequest(tab.id, "download", { id: download.id, action });
      } catch (error) {
        notify({ title: "Couldn't open the download", body: prettyError(error), level: "error" });
      }
    });
  }

  downloadRow(k, d) {
    const failed = d.state === "failed";
    return h_flex().id(`browser-download-${d.id}`).min_h(DOWNLOAD_ROW).pl(9).pr(2).gap(10).flex_none().items_center().rounded(9)
      .child(icon(hero("arrow-down-tray")).text_color(failed ? k.failed_text : k.muted))
      .child(v_flex().flex_1().min_w(0)
        .child(div().min_w(0).truncate().tooltip(d.path).child(d.name))
        .child(div().min_w(0).truncate().text_size(12).text_color(failed ? k.failed_text : k.text_secondary)
          .child(d.state === "done" ? `${downloadStatus(d)} · Done` : downloadStatus(d))))
      .when(!failed, el => el.child(iconControl(k, `browser-download-reveal-${d.id}`, "Show in " + folderName(),
        hero("folder-open"), cx => this.downloadAction(d, "reveal", cx), { size: 26 })));
  }

  // The latest download over the page, at the bottom right: progress, then Show and Open, or why it failed.
  downloadCardView(k) {
    const d = this.downloadCard, done = d.state === "done", failed = d.state === "failed";
    return pageOverlay(v_flex().id("browser-download-card")).absolute().bottom(8).right(8).w(300).max_w("95%")
      .p(10).gap(8).rounded(14).bg(k.popover).shadow_md()
      .child(h_flex().gap(10).items_center()
        .child(done || failed ? icon(kx(done ? "check" : "warn")).text_color(done ? k.done : k.failed_text) : spinner(k, 16, k.text_secondary))
        .child(v_flex().flex_1().min_w(0)
          .child(div().min_w(0).truncate().tooltip(d.path).child(d.name))
          .child(div().min_w(0).truncate().text_size(12).text_color(failed ? k.failed_text : k.text_secondary).child(downloadStatus(d))))
        .child(iconControl(k, "browser-download-dismiss", "Dismiss", hero("x-mark"), cx => {
          this.downloadCard = null;
          cx.notify();
        }, { size: 24 })))
      .when(done, el => el.child(h_flex().gap(6).justify_end()
        .child(textButton(k, "browser-download-reveal", "Show in " + folderName(), cx => this.downloadAction(d, "reveal", cx)))
        .child(textButton(k, "browser-download-open", "Open", cx => this.downloadAction(d, "open", cx), { kind: "primary" }))));
  }

  // Only the dialog knows the token, so no other command (`kavex do browser.clear` included) can
  // clear; any command, its cancel included, disarms it.
  askClear(data, cx) {
    this.dismissChromeMenu(cx);
    const token = randomUUID();
    this.pendingClear = { data, tab: this.tab, token };
    const site = data === "site";
    openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 200, props: {
      title: site ? "Clear cookies and site data?" : "Clear cache?",
      detail: (site ? "Signs you out of sites in Kavex's Browser and removes their local storage, IndexedDB and service workers."
        : "Removes cached images and files from Kavex's Browser.") + " Your usual browser isn't affected. Open pages reload.",
      yes: "Clear", danger: true, command: { name: "browser.clear-" + token }, cancel: { name: "browser.clear-cancel" } } });
  }

  clearData({ data, tab }, cx) {
    if (tab.closed) tab = this.tab;
    cx.spawn(async () => {
      try {
        const done = await browserRequest(tab.id, "clearData", { data });
        setShared(CLEARED, Date.now());
        notify({ title: data === "site" ? "Cookies and site data cleared" : "Cache cleared", level: "success",
          ...(done?.openPagesOnly ? { body: "Site storage was cleared for open pages." } : {}) });
      } catch (error) {
        notify({ title: "Couldn't clear Browser data", body: prettyError(error), level: "error" });
      }
    });
  }

  reloadPages(cx) {
    for (const context of this.contexts.values()) {
      for (const tab of context.tabs) {
        if (tab.started && !tab.closed && /^https?:\/\//i.test(tab.page.url)) this.command("reload", cx, undefined, tab);
      }
    }
  }

  // The page's alert, confirm, prompt or "leave?" waits for this card (or an agent) to answer.
  showDialog(tab, data) {
    tab.dialog = data?.kind ? { ...data, input: data.kind === "prompt" ? InputState.new({ value: data.defaultText ?? "" }) : null } : null;
    tab.dialog?.input?.on("submit", (_e, cx) => this.answerDialog(tab, true, cx));
  }

  answerDialog(tab, accept, cx) {
    const dialog = tab.dialog;
    if (!dialog || dialog.answering) return;
    dialog.answering = true;
    const text = accept && dialog.input ? { text: dialog.input.value() } : {};
    cx.spawn(async (cx) => {
      // A dialog that is already gone (the page moved on) has nothing left to answer.
      await browserRequest(tab.id, "dialog", { accept, ...text }).catch(() => {});
      if (tab.dialog === dialog) tab.dialog = null;
      cx.notify();
    });
    cx.notify();
  }

  agentsAllowed(tab = this.tab) {
    return shared(AGENT_ACCESS)?.[tab.ownerSpace ?? space()] !== false;
  }

  toggleAgentAccess(cx) {
    const id = this.tab.ownerSpace ?? space(), { [id]: _old, ...rest } = shared(AGENT_ACCESS) ?? {};
    setShared(AGENT_ACCESS, this.agentsAllowed() ? { ...rest, [id]: false } : rest);
    cx.notify();
  }

  // Take control pauses the agent's actions on this tab; Let agent continue hands it back.
  handOver(paused, cx) {
    const tab = this.tab;
    cx.spawn(async (cx) => {
      try { tab.agent = await browserRequest(tab.id, "control", { paused }); } catch {}
      if (tab === this.tab) cx.notify();
    });
  }

  agentLabel(agent) {
    const found = agent?.terminal ? agents().find(item => item.address === agent.terminal) : null;
    const name = found ? cleanText(found.program?.name, 44) || agentName(found) : "An agent";
    return name[0].toUpperCase() + name.slice(1);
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

  // The address row: back, forward, reload (✕ while loading), the mono address, and Design at the
  // end. It stays in Design mode. Queued notes add the counted Send before Design while browsing.
  toolbar(k) {
    const narrow = this.narrowChrome, page = this.page, error = this.tab.addressError;
    const designDisabled = !page.url || page.url === "about:blank" || page.loading || Boolean(page.error);
    const send = page.inspecting ? null : this.sendSplit(k, false);
    const serverKey = key => (_e, cx) => { cx.stop_propagation(); this.serverKey(key, cx); };
    const zoom = this.zoomFor(this.tab), remote = this.forwards.remote(this.tab, page.url), scheme = this.schemeFor(this.tab);
    const agent = !page.inspecting && this.agentShown ? this.tab.agent : null, paused = agent?.paused === true;
    const outline = error ? k.failed : this.addressFocused ? k.accent : agent && !paused ? k.accent : paused ? k.hover_strong : k.border;
    return h_flex().id("browser-toolbar").relative().flex_none().min_w(0).px(8).py(3).items_start()
      .child(h_flex().h(30).gap(2).flex_none().items_center()
        .child(iconControl(k, "browser-back", "Back", hero("chevron-left"), cx => this.command("back", cx), { disabled: !page.canBack }))
        .child(iconControl(k, "browser-forward", "Forward", hero("chevron-right"), cx => this.command("forward", cx), { disabled: !page.canForward }))
        .child(page.loading
          ? iconControl(k, "browser-stop", "Stop loading", hero("x-mark"), cx => this.command("stop", cx))
          : iconControl(k, "browser-reload", "Reload", hero("arrow-path"), cx => this.retry(cx), { disabled: !this.started })))
      .child(v_flex().id("browser-address").flex_1().min_w(0).pl(4).pr(narrow ? 4 : 6).gap(4)
        .child(h_flex().h(30).min_w(0).pl(agent ? 3 : 12).pr(12).items_center().rounded(10).bg(k.well).border_1()
          .key_context(ADDRESS_CONTEXT).on_action(SERVER_KEYS.up, serverKey("up")).on_action(SERVER_KEYS.down, serverKey("down"))
          .on_action(SERVER_KEYS.enter, serverKey("enter")).on_action(SERVER_KEYS.escape, serverKey("escape"))
          .border_color(outline)
          .when(Boolean(agent), el => el.child(this.agentChip(k, agent)))
          .when(Boolean(remote), el => el.child(h_flex().id("browser-machine").accessibility_label(`Runs on ${remote.machine}`)
            .tooltip(`Runs on ${remote.machine}, forwarded to this computer`).h(22).max_w(120).mr(6).px(7).flex_none().items_center()
            .rounded(7).bg(k.pill).text_size(11.5).text_color(k.text_secondary).child(div().min_w(0).truncate().child(remote.machine))))
          // The address reads quieter until it's being edited.
          .child(Input.new(this.addressInput).accessibility_label("Web address").w_full().h(28).min_w(0)
            .font_family(MONO).text_size(12).text_color(this.addressFocused ? k.foreground : k.text_secondary))
          .when(zoom !== 1, el => el.child(activateButton(h_flex().id("browser-zoom-badge").role("button")
            .accessibility_label(`Page zoom ${zoomPercent(zoom)}, reset to 100%`).tooltip("Reset zoom to 100%")
            .h(22).px(7).flex_none().items_center().rounded(7).bg(k.pill).text_size(11.5).text_color(k.text_secondary)
            .cursor_pointer().hover(s => s.text_color(k.foreground)), cx => this.changeZoom(0, cx), k).child(zoomPercent(zoom))))
          .when(scheme !== "system", el => el.child(activateButton(h_flex().id("browser-appearance-badge").role("button")
            .accessibility_label(`Page appearance ${SCHEME_LABELS[scheme]}, follow the system`).tooltip("Follow the system appearance")
            .h(22).ml(4).px(7).flex_none().items_center().rounded(7).bg(k.pill).text_size(11.5).text_color(k.text_secondary)
            .cursor_pointer().hover(s => s.text_color(k.foreground)), cx => this.changeScheme(this.hostKey(this.tab), "system", cx), k)
            .child(SCHEME_LABELS[scheme]))))
        .when(Boolean(error), el => el.child(div().text_size(12).text_color(k.failed_text).child(error))))
      .child(h_flex().h(30).gap(6).flex_none().items_center()
        .when(Boolean(send), el => el.child(send))
        .child(pillToggle(k, "browser-design-mode", "Design mode", "Design", kx("target"), page.inspecting,
          cx => this.toggleDesign(cx), { disabled: designDisabled, iconOnly: narrow || Boolean(agent) && this.compactAgent })))
      .when(Boolean(agent), el => el.child(this.agentSeam(k, paused)));
  }

  get agentShown() { return Boolean(this.tab.agent) && this.started && this.agentsAllowed(); }

  get compactAgent() { return (this.chromeWidth ?? 512) < 520; }

  // The device bar's widths decide where its menus open; Design mode's frame takes 20 px.
  get deviceBarSize() {
    const width = (this.chromeWidth ?? 512) - (this.page.inspecting ? 20 : 0);
    const wrap = width < 410;
    return { wide: width >= 530, compact: width < 640, iconsOnly: !wrap && width < 680, wrap };
  }

  get fitZoom() {
    const tab = this.tab;
    return (tab.device.scale === "fit" && tab.deviceLayout?.scale)
      || fitDevice(this.previewSize, tab.device);
  }

  get deviceZoom() { return this.tab.device.scale === "fit" ? this.fitZoom : this.tab.device.scale; }

  gripElements(k) {
    const { width, height } = this.tab.device, zoom = this.deviceZoom;
    return deviceGrips(this.previewSize, this.tab.device, zoom, this.tab.deviceLayout).map(({ id, dx, dy, x, y, w, h }) =>
      gripCursor(h_flex().id("browser-device-grip-" + id).absolute().left(x).top(y).w(w).h(h)
        .items_center().justify_center().hover(s => s.bg(k.hover_strong)), dx, dy)
        .child(div().w(dx === 0 ? 24 : 3).h(dy === 0 ? 24 : 3).rounded(2).bg(k.text_faint))
        .on_mouse_down("left", (event, cx) => {
          cx.stop_propagation();
          this.deviceDrag = { x: event.position.x, y: event.position.y, width, height, zoom, dx, dy };
          cx.notify();
        }));
  }

  deviceDragLayer() {
    const drag = this.deviceDrag;
    return dragLayer("browser-device-drag", el => gripCursor(el, drag.dx, drag.dy), (event, cx) => {
      if (this.deviceDrag !== drag) return;
      const width = clampDimension(drag.width + 2 * drag.dx * (event.position.x - drag.x) / drag.zoom);
      const height = clampDimension(drag.height + 2 * drag.dy * (event.position.y - drag.y) / drag.zoom);
      if (width !== this.tab.device.width || height !== this.tab.device.height) this.changeDevice({ width, height }, cx);
    }, cx => { if (this.deviceDrag === drag) { this.deviceDrag = null; cx.notify(); } });
  }

  // The device bar: device menu, width × height and swap, Fit, "DPR 2 · Touch", then X-ray and Rulers.
  // Its fixed widths place the menus under their triggers (see devicePopup).
  deviceToolbar(k) {
    const { wide, compact, iconsOnly, wrap } = this.deviceBarSize;
    const device = this.tab.device, fieldWidth = compact ? 38 : 44;
    const label = DEVICES.find(entry => entry.id === device.preset)?.name ?? "Responsive";
    const choose = (id, text, width, summary = false) => activateButton(
      h_flex().id("browser-device-" + id).role("button").accessibility_label(text).tooltip(summary ? "Device pixel ratio and touch" : text)
        .track_focus(this.deviceTriggerFocus[id]).w(width).h(28).flex_none().pl(summary ? 6 : 10).pr(summary ? 6 : 8).gap(6)
        .items_center().rounded(9).text_size(summary ? 12 : 13)
        .text_color(this.deviceMenu === id ? k.foreground : summary ? k.muted : k.text_secondary)
        .cursor_pointer().hover(s => s.bg(k.card).text_color(k.foreground))
        .when(this.deviceMenu === id, el => el.bg(k.pill))
        .child(div().flex_1().min_w(0).truncate().child(text))
        .when(!summary, el => el.child(svg(ICONS + "chevron-down.svg").size(12).flex_none())),
      cx => this.toggleDeviceMenu(id, cx), k);
    const field = (axis, text) => device.preset === "responsive"
      ? div().w(fieldWidth).h(26).flex_none().rounded(8).bg(k.well).border_1().border_color(k.border)
        .child(Input.new(this.deviceInputs[axis]).id("browser-device-" + axis).accessibility_label(text)
          .size_full().px(6).font_family(MONO).text_size(12).text_color(k.foreground))
      : div().w(fieldWidth).flex_none().text_center().font_medium().text_color(k.foreground).child(String(device[axis]));
    const overlays = h_flex().gap(8).flex_none().items_center()
      .child(pillToggle(k, "browser-device-xray", "X-ray", "X-ray", kx("eye"), device.xray,
        cx => this.changeDevice({ xray: !device.xray }, cx), { iconOnly: iconsOnly }))
      .child(pillToggle(k, "browser-device-rulers", "Rulers", "Rulers", kx("ruler"), device.rulers,
        cx => this.changeDevice({ rulers: !device.rulers }, cx), { iconOnly: iconsOnly }));
    const scale = choose("scale", device.scale === "fit" ? "Fit" : percent(device.scale), compact ? 58 : 64);
    return v_flex().id("browser-device-toolbar").flex_none().min_w(0).px(10).border_b_1().border_color(k.border)
      .child(h_flex().min_w(0).h(44).gap(8).items_center().overflow_hidden()
        .child(choose("preset", label, compact ? 92 : 120))
        .child(separator(k))
        .child(h_flex().gap(6).flex_none().items_center()
          .child(field("width", "Viewport width"))
          .child(div().w(8).flex_none().text_center().text_color(k.muted).child("×"))
          .child(field("height", "Viewport height"))
          .child(iconControl(k, "browser-device-rotate", "Rotate viewport", kx("rotate"),
            cx => this.changeDevice({ width: device.height, height: device.width, rotated: !device.rotated }, cx))))
        .when(!wrap, el => el.child(separator(k)).child(scale)
          .when(wide, el => el.child(choose("dpr", dprLabel(device.dpr) + (device.touch ? " · Touch" : " · Touch off"), 116, true)))
          .child(div().flex_1().min_w(0))
          .child(overlays)))
      // Narrow panels give Fit and the toggles a second line.
      .when(wrap, el => el.child(h_flex().h(36).pb(8).gap(8).items_center().child(scale).child(div().flex_1().min_w(0)).child(overlays)));
  }

  devicePopup(k) {
    const menu = this.deviceMenu, device = this.tab.device, { compact, wrap } = this.deviceBarSize;
    const choices = menu === "preset" ? DEVICES.map(entry => ({
      id: entry.id, label: entry.name, detail: entry.id === "responsive" ? "" : `${entry.width} × ${entry.height}`,
      active: entry.id === device.preset, pick: cx => this.pickDevice(entry, cx),
    })) : menu === "scale" ? DEVICE_SCALES.map(scale => ({
      id: scale === "fit" ? "fit" : String(scale * 100), label: scale === "fit" ? "Fit" : percent(scale),
      detail: scale === "fit" ? percent(this.fitZoom) : "",
      active: scale === device.scale, pick: cx => { this.closeDeviceMenu(cx, true); this.changeDevice({ scale }, cx); },
    })) : [
      { id: "touch", label: "Touch", detail: device.touch ? "On" : "Off", active: device.touch,
        pick: cx => { this.closeDeviceMenu(cx, true); this.changeDevice({ touch: !device.touch }, cx); } },
      ...DEVICE_DPRS.map(dpr => ({
        id: String(dpr), label: dprLabel(dpr), active: dpr === device.dpr,
        pick: cx => { this.closeDeviceMenu(cx, true); this.changeDevice({ dpr }, cx); },
      })),
    ];
    const available = this.bodyWidth ?? this.chromeWidth ?? 512;
    const width = Math.max(1, Math.min(menu === "preset" ? 280 : 200, available - 12));
    // The bar's padding, its triggers' widths, and 17 px for each separator with its gaps.
    const left = menu === "preset" || (menu === "scale" && wrap) ? 10 : menu === "scale" ? (compact ? 266 : 306) : (compact ? 332 : 378);
    // A GPUI scrollbar wraps its content in a new layout node. Position an
    // outer popover so the scrollbar can never take space from the preview.
    const rows = scrollRows("browser-device-menu-list-" + menu, choices.length, MENU_ROW, Math.max(1, (this.bodyHeight || 410) - 20)).w_full()
      .children(choices.map(({ id, label, detail, active, pick }) => activateButton(h_flex()
        .id("browser-device-" + menu + "-" + id).role("button").accessibility_label(detail ? `${label}, ${detail}` : label)
        .h(MENU_ROW).px(10).gap(10).flex_none().items_center().rounded(9).cursor_pointer().hover(s => s.bg(k.hover))
        .text_color(k.foreground)
        .child(h_flex().size(16).flex_none().text_color(k.accent).when(active, el => el.child(icon(kx("check")))))
        .child(div().flex_1().min_w(0).truncate().child(label))
        .when(Boolean(detail), el => el.child(div().flex_none().font_family(MONO).text_size(11).text_color(k.muted).child(detail))), pick, k)));
    return pageOverlay(v_flex().id("browser-device-menu-" + menu)
      .absolute().top(4).left(Math.min(left, Math.max(0, available - width - 6))).w(width).p(6)
      .rounded(14).bg(popoverOn(k, k.well)).shadow_md()
      .track_focus(this.deviceMenuFocus).tab_index(0).accessibility_label(menu === "preset" ? "Device presets" : menu === "scale" ? "Preview zoom" : "Device pixel ratio and touch")
      .child(rows));
  }

  get splitWidth() { return this.bodyWidth ?? this.chromeWidth ?? 512; }
  get toolsWidth() { return dockWidth(this.splitWidth, this.dockWidth); }

  devtoolsSplitter(k) {
    return div().id("browser-devtools-splitter").accessibility_label("Resize DevTools dock")
      .w(5).h_full().flex_none().cursor_col_resize().bg(k.border).hover(s => s.bg(k.hover_strong))
      .tab_index(0).focus(s => s.bg(k.accent))
      .on_key_down((event, cx) => {
        const key = event.key.toLowerCase();
        if (!["left", "right", "home", "end"].includes(key)) return;
        cx.stop_propagation();
        const width = key === "home" ? 0 : key === "end" ? this.splitWidth : this.toolsWidth + (key === "left" ? 10 : -10);
        this.dockWidth = dockWidth(this.splitWidth, width);
        saveValue(DEVTOOLS_WIDTH, String(this.dockWidth));
        cx.notify();
      })
      .on_mouse_down("left", (event, cx) => {
        cx.stop_propagation();
        this.dockDrag = { x: event.position.x, width: this.toolsWidth };
        cx.notify();
      });
  }

  devtoolsDragLayer() {
    const drag = this.dockDrag;
    return dragLayer("browser-devtools-drag", el => el.cursor_col_resize(), (event, cx) => {
      if (this.dockDrag !== drag) return;
      const width = dockWidth(this.splitWidth, drag.width + drag.x - event.position.x);
      if (width !== this.dockWidth) { this.dockWidth = width; cx.notify(); }
    }, cx => {
      if (this.dockDrag !== drag) return;
      this.dockDrag = null;
      if (this.dockWidth != null) saveValue(DEVTOOLS_WIDTH, String(this.dockWidth));
      cx.notify();
    });
  }

  annotationMenu(mode, cx) {
    const context = this.noteContext();
    context.menu = context.menu === mode ? null : mode;
    context.picker = false;
    context.reviewing = false;
    if (!context.menu) this.focusDraft();
    cx.notify();
  }

  // Send: the count of notes in a dark circle, and a ▾ half that opens the queue. Design mode always
  // shows it, on the pill fill with faint text while there is nothing to send.
  sendSplit(k, design) {
    const tab = this.tab, id = this.currentSpace(), context = this.noteContext(tab, id);
    // Only this tab's notes: a gone tab's notes have moved to the tab that took its place, and a
    // closed agent's are in Saved notes.
    const pending = this.batch(id, tab).filter(pin => this.pinBelongs(pin, tab));
    if (!pending.length && !design && !context.draft) return null;
    const target = this.recipient(this.recipients(id), id, tab);
    const eligible = pending.filter(pin => this.pinMatches(pin, tab, target));
    const count = eligible.length || pending.length;
    const label = "Send queued notes" + (target ? " to " + agentName(target) : "");
    const [bg, fg] = count ? [k.solid, k.solid_foreground] : [k.pill, k.text_faint];
    const pressed = soft(k.muted, "40");
    return h_flex().id("browser-send-split").h(28).flex_none().items_center().rounded(14).overflow_hidden()
      .bg(bg).text_color(fg).font_semibold()
      .child(h_flex().id("browser-send").role("button").accessibility_label(label).tooltip(label)
        .h_full().gap(7).pl(count ? 5 : 14).pr(10).items_center()
        .when(count > 0, el => el.child(h_flex().id("browser-send-count").size(18).flex_none().items_center().justify_center()
          .rounded_full().bg(fg).text_color(bg).text_size(11).child(String(count))))
        // Narrow panels keep the count and drop the word, which the accessible name still says.
        .when(!count || !this.narrowChrome, el => el.child(context.sending ? "Sending" : "Send"))
        .when(eligible.length > 0 && !noteBusy(context) && !context.picker,
          button => activateButton(button.cursor_pointer().hover(style => style.opacity(0.88)),
            cx => this.send(cx, tab, id, target, eligible, eligible), k))
        // Notes that wait to be assigned (moved here from a tab that's gone): Send opens the queue
        // that assigns them, rather than doing nothing.
        .when(!eligible.length && pending.length > 0 && Boolean(target) && !noteBusy(context) && !context.picker,
          button => activateButton(button.cursor_pointer().hover(style => style.opacity(0.88)),
            cx => { if (context.menu !== "queue") this.annotationMenu("queue", cx); }, k)))
      .child(div().w(1).h(14).flex_none().bg(count ? fg : k.hover_strong).when(count > 0, el => el.opacity(0.22)))
      .child(activateButton(h_flex().id("browser-annotation-queue").role("button").accessibility_label("Show pending annotations")
        .tooltip("Show pending annotations").size(28).flex_none().items_center().justify_center()
        .text_color(count ? fg : k.foreground)
        .when(context.menu === "queue", el => el.bg(pressed))
        .cursor_pointer().hover(style => style.bg(pressed))
        .child(svg(ICONS + "chevron-down.svg").size(12)), cx => this.annotationMenu("queue", cx), k));
  }

  // The design bar: leave, the hint with its keys in bold, Send, then device view, console and more.
  annotationHeader(k) {
    const context = this.noteContext(), tab = this.tab;
    const pass = window()?.platform === "macos" ? "⌘" : "Ctrl";
    const runs = this.region ? [["Drag"], " a region · ", ["Esc"], " to cancel"]
      : this.capture ? ["Capturing region…"]
      : this.draft ? ["Hold ", [pass], " to use page · ", ["Esc"], " to cancel"]
      : [["Click"], " or ", ["drag"], " to select · Hold ", [pass], " to use page · ↑↓ to adjust"];
    return h_flex().id("browser-annotation-bar").h(44).pl(6).pr(8).gap(10).flex_none().min_w(0)
      .items_center().bg(k.accent_text_soft)
      .child(iconControl(k, "browser-exit-design", "Exit Design Mode", hero("x-mark"), cx => this.exitDesign(cx), { color: k.accent_text }))
      .child(h_flex().flex_1().min_w(0).overflow_hidden().items_center().text_color(k.accent_text)
        .children(runs.map(run => Array.isArray(run)
          ? div().flex_none().font_semibold().text_color(k.foreground).child(run[0])
          : div().flex_none().whitespace_nowrap().child(run))))
      .child(this.sendSplit(k, true))
      .child(separator(k, k.hover_strong))
      .child(h_flex().gap(2).flex_none().items_center()
        .child(iconControl(k, "browser-device", deviceLabel(tab), kx("phone"), cx => this.toggleDevice(cx),
          { active: tab.devicePreview, disabled: !this.started, color: k.foreground }))
        .child(iconControl(k, "browser-bar-console", "Console", kx("term"), cx => this.toggleConsole(cx),
          { active: this.diagnostic === "console", disabled: !this.started, color: k.foreground }))
        .child(iconControl(k, "browser-annotation-settings", "Annotation settings", hero("ellipsis-horizontal"),
          cx => this.annotationMenu("settings", cx), { active: context.menu === "settings", color: k.foreground })));
  }

  exitDesign(cx) {
    if (this.draft) this.cancelNote(cx);
    const context = this.noteContext();
    context.menu = null;
    context.picker = false;
    context.reviewing = false;
    this.diagnostic = null;
    this.command("inspect", cx, { enabled: false });
  }

  // Batch, pressed or not: on, Enter adds the note to the batch that the bar's Send sends.
  batchToggle(k, draft, compact = false) {
    const on = this.batchEdits;
    return activateButton(h_flex().id("browser-batch-edits").role("button").accessibility_label(on ? "Batch edits on" : "Batch edits off")
      .tooltip(on ? "Batch on · Switch to direct sending" : "Batch notes · Queue changes to send together")
      .h(compact ? 26 : 30).gap(6).flex_none().items_center().justify_center().rounded(15).text_size(12)
      .when(compact, el => el.w(26)).when(!compact, el => el.pl(9).pr(11))
      .bg(on ? k.accent_text_soft : k.clear).text_color(on ? k.accent_text : k.text_secondary)
      .cursor_pointer().hover(style => style.bg(on ? soft(k.accent, "3d") : k.pill).text_color(k.foreground))
      .child(icon(kx("layers"))).when(!compact, el => el.child("Batch")), cx => {
      this.toggleBatch(cx);
      if (draft && draft === this.draft) draft.input.focus();
    }, k);
  }

  fileReferences(k, draft) {
    const files = draft.filePaths.map(path => {
      const parts = path.split(path.startsWith("/") ? "/" : /[\\/]/).filter(Boolean);
      return { path, name: parts.pop() || path, folder: parts.pop() };
    });
    const rule = soft(k.foreground, "24");
    // Keep both edges outside the scrollable rows so the last row stays whole.
    return scrollRows("browser-note-files", files.length, FILE_ROW, draft.fileRows * FILE_ROW + 2, 0, 2)
      .mx(NOTE_PAD).rounded(10).border_1().border_color(rule).bg(k.pill)
      .children(files.map(({ path, name, folder }, index) => {
        const duplicate = folder && files.some(file => file.name === name && file.path !== path);
        return h_flex().h(FILE_ROW).flex_none().min_w(0).gap(8).pl(10).pr(6).items_center()
          .when(index > 0, row => row.border_t_1().border_color(rule))
          .child(h_flex().flex_1().min_w(0).gap(8).items_center().tooltip(path)
            .child(svg(kx("file")).size(15).flex_none().text_color(k.text_secondary))
            .child(div().min_w(0).truncate().text_size(12).text_color(k.foreground).child(name))
            .when(Boolean(duplicate), el => el.child(div().max_w("35%").truncate().text_size(11).text_color(k.text_secondary).child(folder))))
          .child(iconControl(k, "browser-note-remove-file-" + index, "Remove reference to " + path, hero("x-mark"),
            cx => this.updateFiles(draft, draft.filePaths.filter(item => item !== path), cx), { size: 24, color: k.muted }));
      }));
  }

  // The approach area only reveals the target. The colored card itself owns
  // the drop, so releases in the surrounding space cannot attach anything.
  fileDropHint(k, layout, receive) {
    const reach = 56, ease = { duration: 150, easing: "ease-out" };
    const width = (this.noteSize?.width / layout.scale || layout.width) + reach * 2;
    const height = (this.noteSize?.height / layout.scale || 50) + reach * 2;
    // Keep the card centered as it grows. Changing the measured size starts
    // a new motion identity so editing the note never animates the hitbox.
    return v_flex().id("browser-note-drop-hint").absolute().inset(0).items_center().justify_center()
      .child(div().id(`browser-note-approach-${width}-${height}`).relative().flex_none().w(width).h(height)
        .opacity(0).file_drag_over(s => s.opacity(1).w(width + 28).h(height + (layout.expanded ? 28 : 44)))
        .transition("width", ease).transition("height", ease)
        .child(div().id("browser-note-drop-target").absolute().inset(reach).rounded(16).shadow_lg().bg(k.popover)
          .on_drop(receive)
          .child(v_flex().size_full().items_center().justify_center().gap(3).rounded(16)
            .border_1().border_color(k.accent_text).bg(k.pill)
            .file_drag_over(s => s.bg(k.accent_text_soft).border_color(k.accent).border_2())
            .child(h_flex().items_center().gap(7).text_color(k.accent_text).text_size(13).font_semibold()
              .child(icon(hero("arrow-down-tray"))).child("Drop here to reference files"))
            .child(div().text_size(11).text_color(k.text_secondary).child("Only paths are shared")))));
  }

  compactNote(k, draft, layout) {
    const tab = this.tab, id = this.currentSpace(), context = this.noteContext(tab, id);
    const { target, ready, expanded } = layout;
    const busy = noteBusy(context);
    const label = this.batchEdits ? (draft.editing ? "Save note" : "Add to stack")
      : target ? "Send note to " + agentName(target) : "Send note";
    const actionWord = this.batchEdits ? (draft.editing ? "Save" : "Add") : "Send";
    const shortcut = label + " · Enter to submit · Shift+Enter for a new line";
    const apply = cx => {
      if (ready) this.submitNote(cx, tab, id, target, draft);
    };
    const chip = text => h_flex().h(18).px(7).items_center().rounded(7).bg(k.accent_text_soft).text_color(k.accent_text)
      .font_family(MONO).text_size(11).child(div().min_w(0).truncate().child(text));
    // Center the first line beside the 24px close button. Its height must
    // match that row so every additional line adds the full line height.
    const editor = v_flex().relative().flex_1().min_w(0).pb(expanded ? 2 : 5).key_context(NOTE_CONTEXT)
      .on_action(SEND_NOTE, (_e, cx) => { cx.stop_propagation(); apply(cx); })
      .on_action(CANCEL_NOTE, (_e, cx) => this.key({ key: "escape" }, cx))
      .child(Textarea.new(draft.input).accessibility_label("Describe the change").w_full().flex_none().px(2)
        .bg(k.popover).text_color(k.foreground).text_size(13).line_height(`${NOTE_LINE}px`)
        .token(({ token, selected }) => h_flex().w(chipWidth(token.label) + 4).h(NOTE_LINE).pr(4).items_center()
          .child(chip(token.label).w(chipWidth(token.label)).when(selected, el => el.bg(soft(k.accent, "4d")))))
        .on_token_click(({ range }) => { draft.input.set_selected_range(range); draft.input.focus(); }))
      .when(Boolean(layout.placeholderLeft), el => el.child(div().absolute().left(layout.placeholderLeft).right(0).top(0)
        .truncate().text_size(13).line_height(`${NOTE_LINE}px`).text_color(k.muted).child("Describe the change")));
    const actionId = this.batchEdits ? "browser-note-add" : "browser-send-note";
    const cancel = iconControl(k, "browser-note-cancel", cancelLabel(draft), hero("x-mark"),
      cx => this.cancelNote(cx, draft), { size: 24, color: k.muted });
    const actionBg = ready ? k.accent_text : k.accent_text_soft;
    const actionFg = ready ? k.popover : k.accent_text;
    const actionGlyph = busy ? spinner(k, 14, actionFg)
      : icon(this.batchEdits ? hero(draft.editing ? "document-check" : "plus") : kx("arrowup"));

    if (!expanded) {
      return h_flex().id("browser-note-compact").w_full().flex_none().pl(12).pr(9).py(9).gap(8).items_end()
        .when(draft.pin.kind === "region", row => row.child(chip("Region").flex_none().self_start()
          .mt((NOTE_BUTTON - 18) / 2)))
        .child(editor)
        .child(h_flex().h(NOTE_BUTTON).flex_none().gap(6).items_center()
          .child(cancel)
          .child(this.batchToggle(k, draft, true))
          .child(h_flex().id(actionId).role("button").accessibility_label(label).tooltip(shortcut)
            .size(NOTE_BUTTON).flex_none().items_center().justify_center().rounded_full()
            .bg(actionBg).text_color(actionFg)
            .when(ready, el => activateButton(el.cursor_pointer().hover(style => style.opacity(0.88)), apply, k))
            .child(actionGlyph)));
    }

    const files = draft.filePaths.length > 0, feedback = Boolean(layout.status || layout.notice);
    const roomy = files && (this.previewSize?.height ?? Infinity) / layout.scale >= 260;
    return v_flex().id("browser-note-expanded").w_full().flex_none()
      .child(h_flex().w_full().flex_none().min_w(0).p(NOTE_PAD).gap(8).items_start()
        .when(draft.pin.kind === "region", row => row.child(chip("Region").flex_none().mt(3)))
        .child(editor.mt(2).when(roomy, el => el.min_h(2 * NOTE_LINE)))
        .child(cancel))
      .when(files, col => col.child(this.fileReferences(k, draft)))
      .when(feedback, col => col
        .child(v_flex().w_full().flex_none().px(NOTE_PAD).pt(files ? NOTE_PAD : 0).pb(NOTE_PAD).gap(3)
          .when(Boolean(layout.status), el => el.child(div().h(18).flex_none().truncate().text_size(12).text_color(k.muted).child(layout.status)))
          .when(Boolean(layout.notice), el => el.child(div().min_h(18).max_h(72).overflow_hidden().flex_none().text_size(12).line_height("18px")
            .text_color(layout.notice.error ? k.failed_text : k.muted).tooltip(layout.notice.text).child(layout.notice.text)))))
      .when(!files || feedback, col => col.child(div().h(1).mx(NOTE_PAD).flex_none().bg(k.border)))
      .child(h_flex().id("browser-note-footer").w_full().h(NOTE_FOOTER).flex_none().px(NOTE_PAD).gap(6).items_center()
        .child(this.batchToggle(k, draft, layout.narrow))
        .child(div().flex_1().min_w(0).when(draft.filePaths.length > draft.fileRows, el => el.truncate().text_size(11).text_color(k.muted)
          .tooltip("Only the file paths are shared").child(pathCount(draft.filePaths))))
        .child(h_flex().id(actionId).role("button").accessibility_label(label).tooltip(shortcut)
          .h(32).px(14).gap(6).flex_none().items_center().justify_center().rounded(16).text_size(12).font_semibold()
          .bg(actionBg).text_color(actionFg)
          .when(ready, el => activateButton(el.cursor_pointer().hover(style => style.opacity(0.88)), apply, k))
          .child(actionGlyph).child(actionWord)));
  }

  composeLayout(draft, context) {
    if (!draft) return null;
    const tab = this.tab, id = this.currentSpace();
    const content = draft.input.content(), { note, elements } = readComment(content, draft.evidence);
    const hasText = Boolean(note), hasEvidence = draft.pin.kind === "region" || elements.length > 0;
    const busy = noteBusy(context), target = this.recipient(this.recipients(id), id, tab);
    const full = !draft.editing && this.storedPins(id).length >= MAX_PINS;
    const canSend = target && !context.picker && (!draft.editing || this.pinMatches(draft.pin, tab, target));
    const ready = hasText && hasEvidence && !busy && (this.batchEdits ? !full : Boolean(canSend));
    const status = !hasText && !busy ? "" : context.filing ? "Saving…" : context.sending ? "Sending…"
      : !hasEvidence ? "Select an element" : this.batchEdits && full ? "Queue full"
      : !this.batchEdits && !canSend ? (target ? "Assign this note before sending" : "No local recipient") : "";
    const notice = draft.fileError ? { error: true, text: draft.fileError }
      : context.feedback?.error || context.feedback?.text?.includes("newer edit") ? context.feedback : null;
    // This estimate only chooses between inline controls and the footer. GPUI
    // lays out the actual rows, including inline tokens, at the rendered width.
    const scale = herdr.settings().zoom;
    const compactWidth = Math.min(NOTE_WIDTH, (this.noteSize?.width ?? Infinity) / scale);
    const inlineWidth = compactWidth - 2 - 21 - 8 - NOTE_CONTROLS - 4;
    let used = draft.pin.kind === "region" ? chipWidth("Region") + 6 : 0;
    for (const { token } of content.tokens) used += chipWidth(token.label) + 4;
    for (const ch of content.text) {
      if (used > inlineWidth - 12) break;
      if (ch !== "\uFFFC") used += ch === "\t" ? 18 : charWidth(ch);
    }
    const expanded = compactWidth < 300 || draft.filePaths.length > 0 || content.text.includes("\n") || content.tokens.length >= 2
      || Boolean(status || notice) || used > inlineWidth - 12;
    const placeholderLeft = hasText || content.tokens.length !== 1 ? 0
      : chipWidth(content.tokens[0].token.label) + 9;
    return { target, ready, status, notice, expanded, placeholderLeft, scale, narrow: compactWidth < 260,
      width: expanded ? NOTE_EXPANDED_WIDTH : NOTE_WIDTH };
  }

  // The menus over the page: Browser options (the page tools with no button of their own), the
  // queue (Send ▾) and annotation settings, which names the recipient. A menu needs a definite
  // height to scroll, so each part brings its height along.
  inspectorMenu(k, context) {
    const tab = this.tab, id = this.currentSpace(), draft = this.draft, pending = this.pins(id, tab);
    const mode = context.menu;
    const all = mode === "settings" ? this.recipients(id) : null;
    const target = all ? this.recipient(all, id, tab) : null;
    const parts = [];
    const row = (rowId, label, action, opts) => parts.push([menuRow(k, rowId, label, action, opts), MENU_ROW]);
    if (mode === "queue") {
      if (draft) row("browser-cancel-draft", cancelLabel(draft), cx => this.cancelNote(cx, draft), { path: hero("x-mark") });
      else if (!pending.length) parts.push([div().h(MENU_ROW).px(9).flex_none().text_color(k.muted).child("No queued notes"), MENU_ROW]);
      parts.push(this.notes(k));
    }
    // Design mode has its own button in the address row.
    if (mode === "browser") {
      if (pending.some(pin => !this.pinBelongs(pin, tab))) {
        row("browser-saved-notes", "Saved notes", cx => this.annotationMenu("queue", cx));
      }
      const label = text => parts.push([div().h(MENU_LABEL).px(9).pt(6).flex_none().text_size(11).text_color(k.text_faint).child(text), MENU_LABEL]);
      label("Page");
      if (!this.unsupported.has("find")) {
        row("browser-find-open", "Find on page", cx => { this.dismissChromeMenu(cx); this.openFind(cx); }, { disabled: !this.canFind });
      }
      if (!this.unsupported.has("zoom")) parts.push([this.zoomRow(k, tab), MENU_ROW]);
      parts.push([this.appearanceRow(k, tab), MENU_ROW]);
      row("browser-hard-reload", "Hard reload", cx => { this.dismissChromeMenu(cx); this.hardReload(cx); }, { disabled: !this.started });
      row("browser-restart", "Restart preview", cx => { this.dismissChromeMenu(cx); this.command("restart", cx); }, { disabled: !this.started });
      parts.push([menuSeparator(k), MENU_SEPARATOR]);
      label("Tools");
      row("browser-device", deviceLabel(tab), cx => this.toggleDevice(cx), { disabled: !this.started });
      row("browser-devtools", devtoolsLabel(tab), cx => this.toggleDevtools(cx), { disabled: this.devtoolsDisabled });
      row("browser-console", "Console", cx => this.toggleConsole(cx), { disabled: !this.started });
      row("browser-network", "Network", cx => { this.dismissChromeMenu(cx); this.diagnose("network", cx); }, { disabled: !this.started });
      parts.push([menuSeparator(k), MENU_SEPARATOR]);
      row("browser-agent-access", "Let agents use this browser", cx => this.toggleAgentAccess(cx), { checked: this.agentsAllowed() });
      row("browser-downloads", "Downloads", cx => this.showDownloads(cx), { path: hero("arrow-down-tray") });
      row("browser-reopen-tab", "Reopen closed tab", cx => { this.dismissChromeMenu(cx); this.reopenTab(cx); },
        { disabled: !this.contexts.get(this.owner)?.closed.length });
      parts.push([menuSeparator(k), MENU_SEPARATOR]);
      row("browser-clear-site-data", "Clear cookies and site data", cx => this.askClear("site", cx), { disabled: !this.started });
      row("browser-clear-cache", "Clear cache", cx => this.askClear("cache", cx), { disabled: !this.started });
    }
    if (mode === "downloads") {
      const list = this.downloadList;
      if (!list?.length) {
        parts.push([div().h(MENU_ROW).px(9).flex_none().text_color(k.muted).child(list ? "No downloads yet" : "Loading…"), MENU_ROW]);
      }
      for (const d of list ?? []) parts.push([this.downloadRow(k, d), DOWNLOAD_ROW]);
    }
    if (mode === "settings") {
      row("browser-annotation-open-queue", "Show pending annotations", cx => this.annotationMenu("queue", cx));
      row("browser-region", this.region ? "Cancel region" : "Capture region", cx => {
        this.annotationMenu("settings", cx); this.toggleRegion(cx);
      }, { disabled: Boolean(draft || this.capture || this.sending) });
      row("browser-design-console", "Console", cx => { this.annotationMenu("settings", cx); this.diagnose("console", cx); });
      row("browser-design-network", "Network", cx => { this.annotationMenu("settings", cx); this.diagnose("network", cx); });
      row("browser-design-reload", "Reload preview", cx => { this.annotationMenu("settings", cx); this.retry(cx); });
      row("browser-design-restart", "Restart preview", cx => { this.annotationMenu("settings", cx); this.command("restart", cx); });
    }
    if (mode === "settings") parts.push([menuSeparator(k), MENU_SEPARATOR], this.recipientRow(k, tab, id, all, target));
    const feedback = this.captureError ? { error: true, text: this.captureError } : context.feedback;
    if (feedback?.text) {
      const feedbackHeight = Math.max(FEEDBACK, Math.ceil(feedback.text.length / 32) * 18 + 6);
      parts.push([feedbackLine(k, feedback, context.sending), feedbackHeight]);
    }
    // Padding and the 1 px border that shows keyboard focus on Browser options.
    const fill = popoverOn(k, this.tab.devicePreview ? k.well : k.panel);
    const height = 14 + parts.reduce((sum, [, h]) => sum + h, 0) + MENU_GAP * (parts.length - 1);
    // The card is placed at the top right; the rows scroll inside it. A scrollbar wraps the element
    // it's on and keeps only its size, so on the card it would drop the card's place and leave it
    // in the flow, under the page.
    return pageOverlay(v_flex().id("browser-annotation-menu")).absolute().top(6).right(8).w(300).max_w("96%")
      .h(Math.min(Math.max(1, (this.bodyHeight || this.previewSize?.height || 410) - 12), height))
      .flex_none().rounded(14).bg(fill).border_1().border_color(fill).shadow_md().overflow_hidden()
      .when(mode === "browser", el => el.accessibility_label("Browser options").track_focus(this.browserMenuFocus).tab_index(0)
        .focus(style => style.border_color(k.accent)))
      .child(v_flex().id("browser-annotation-menu-rows").size_full().p(6).gap(MENU_GAP).overflow_y_scrollbar()
        .children(parts.map(([el]) => el)));
  }

  // Zoom − 110% +: the percent resets to 100%. Device preview always shows 100%.
  zoomRow(k, tab) {
    const factor = this.zoomFor(tab), off = !this.started || !zoomHost(tab.page.url) || tab.devicePreview;
    const reset = !off && factor !== 1;
    return h_flex().id("browser-zoom").min_h(MENU_ROW).pl(9).pr(2).gap(2).flex_none().items_center()
      .text_color(off ? k.text_faint : k.foreground)
      .child(div().flex_1().min_w(0).truncate().child(tab.devicePreview ? "Zoom (100% in Device preview)" : "Zoom"))
      .child(iconControl(k, "browser-zoom-out", "Zoom out", kx("minus"), cx => this.changeZoom(-1, cx),
        { size: 26, disabled: off || factor <= ZOOM_LEVELS[0] }))
      .child(h_flex().id("browser-zoom-percent").role("button").accessibility_label(reset ? "Reset zoom to 100%" : "Zoom level")
        .when(reset, el => activateButton(el.tooltip("Reset to 100%").cursor_pointer().hover(s => s.bg(k.hover)), cx => this.changeZoom(0, cx), k))
        .w(48).h(26).flex_none().items_center().justify_center().rounded(8).text_size(12).font_family(MONO)
        .child(zoomPercent(factor)))
      .child(iconControl(k, "browser-zoom-in", "Zoom in", kx("plus"), cx => this.changeZoom(1, cx),
        { size: 26, disabled: off || factor >= ZOOM_LEVELS.at(-1) }));
  }

  // While an agent acts on the page: who it is, with Take control (or Let agent continue).
  // The agent using the page, inside the address: its name, then Take control or, once the person
  // has it, Let it continue. The mark breathes while the agent works.
  agentChip(k, agent) {
    const paused = agent.paused === true, who = this.agentLabel(agent), compact = this.compactAgent;
    const tip = paused ? `You have control. ${who} waits for you.` : `${who} is using this page`;
    const mark = svg(AGENT_ICON).size(14).flex_none().text_color(paused ? k.muted : k.accent_text)
      .when(!paused, el => el.loop("opacity", { from: 0.55, to: 1, period: 2800 }));
    const label = paused ? (compact ? "Continue" : `Let ${who} continue`) : "Take control";
    const action = activateButton(h_flex().id(paused ? "browser-agent-continue" : "browser-take-control").role("button")
      .accessibility_label(paused ? `Let ${who} continue` : "Take control").h_full().pl(compact ? 6 : 7).pr(8).gap(5)
      .items_center().cursor_pointer().text_color(paused ? k.accent_text : k.foreground)
      .when(!compact, el => el.border_l_1().border_color(paused ? k.hover_strong : k.accent_text_soft))
      .hover(s => s.bg(paused ? k.hover_strong : k.accent_text_soft)), cx => this.handOver(!paused, cx), k)
      .when(compact, el => el.child(mark))
      .child(svg(BROWSER_ICONS + (paused ? "play.svg" : "pause.svg")).size(10).flex_none())
      .child(label);
    return h_flex().id("browser-agent-chip").accessibility_label(tip).tooltip(tip).h(22).mr(8).flex_none().items_center()
      .rounded(7).overflow_hidden().bg(paused ? k.pill : k.accent_text_soft).text_size(11.5).font_semibold()
      .when(!compact, el => el.child(h_flex().h_full().max_w(140).pl(6).pr(7).gap(5).items_center()
        .text_color(paused ? k.text_secondary : k.accent_text).child(mark).child(div().min_w(0).truncate().child(paused ? "You" : who))))
      .child(action);
  }

  // A line under the header: a light runs along it while the agent works, dashes while the person has control.
  agentSeam(k, paused) {
    const width = this.chromeWidth ?? 680, run = Math.round(width * 0.4);
    return h_flex().id("browser-agent-seam").absolute().left(0).right(0).bottom(0).h(2).overflow_hidden()
      .when(paused, el => el.gap(4).children(Array.from({ length: Math.ceil(width / 10) }, () => div().w(6).h(2).flex_none().bg(k.hover_strong))))
      .when(!paused, el => el.child(div().absolute().top(0).h(2).w(run).rounded(1).bg(k.accent)
        .loop("left", { from: -run, to: width, period: 2400 })));
  }

  // The page's dialog in the Browser's own card, over the top of the page.
  dialogCard(k, dialog) {
    const leave = dialog.kind === "beforeunload", busy = Boolean(dialog.answering);
    const title = leave ? "Leave this page?" : `${zoomHost(dialog.url) || "This page"} says`;
    const message = cleanNote(dialog.message, 600) || (leave ? "Changes you made may not be saved." : "");
    return h_flex().absolute().top(12).left(0).right(0).justify_center()
      .child(pageOverlay(v_flex().id("browser-page-dialog")).accessibility_label(title).w(380).max_w("92%").p(14).gap(10)
        .rounded(14).bg(k.popover).border_1().border_color(k.border).shadow_lg()
        .child(div().font_semibold().child(title))
        .when(Boolean(message), el => el.child(div().text_color(k.text_secondary).child(message)))
        .when(Boolean(dialog.input), el => el.child(h_flex().h(30).px(10).items_center().rounded(8).bg(k.well).border_1()
          .border_color(k.border).child(Input.new(dialog.input).accessibility_label("Answer").w_full().h(28).text_size(13))))
        .child(h_flex().gap(8).justify_end()
          .when(dialog.kind !== "alert", el => el.child(textButton(k, "browser-dialog-dismiss", leave ? "Stay" : "Cancel",
            cx => this.answerDialog(this.tab, false, cx), { disabled: busy })))
          .child(textButton(k, "browser-dialog-accept", leave ? "Leave" : "OK",
            cx => this.answerDialog(this.tab, true, cx), { kind: "primary", disabled: busy }))));
  }

  // Appearance System Light Dark: the page's prefers-color-scheme for this host.
  appearanceRow(k, tab) {
    const host = this.hostKey(tab), current = this.schemeFor(tab), off = !this.started || !host;
    return h_flex().id("browser-appearance").min_h(MENU_ROW).pl(9).pr(2).gap(2).flex_none().items_center()
      .text_color(off ? k.text_faint : k.foreground)
      .child(div().flex_1().min_w(0).truncate().child("Appearance"))
      .children(SCHEMES.map(scheme => textButton(k, "browser-appearance-" + scheme, SCHEME_LABELS[scheme],
        cx => this.changeScheme(host, scheme, cx), { kind: "ghost", active: scheme === current, disabled: off })));
  }

  // Find on page: the field, "2 of 9", previous and next, and close. Enter and Shift+Enter step too.
  findBar(k) {
    const find = this.find, query = this.findInput.value();
    const status = find.error ? "Search failed" : !query || find.matches == null ? ""
      : find.matches ? `${find.active} of ${find.matches}${find.capped ? "+" : ""}` : "No results";
    return pageOverlay(h_flex().id("browser-find")).absolute().top(8).right(8).w(320).max_w("95%").h(40).pl(12).pr(5).gap(4)
      .items_center().rounded(12).bg(k.popover).border_1().border_color(k.border).shadow_md()
      .child(Input.new(this.findInput).accessibility_label("Find on page").flex_1().min_w(0).h(28).text_size(13))
      .when(Boolean(status), el => el.child(div().flex_none().text_size(12)
        .text_color(find.error || find.matches === 0 ? k.failed_text : k.muted).when(Boolean(find.error), el => el.tooltip(find.error)).child(status)))
      .child(iconControl(k, "browser-find-previous", "Previous match", kx("up"), cx => this.runFind(-1, cx), { size: 26, disabled: !find.matches }))
      .child(iconControl(k, "browser-find-next", "Next match", kx("down"), cx => this.runFind(1, cx), { size: 26, disabled: !find.matches }))
      .child(iconControl(k, "browser-find-close", "Close find", hero("x-mark"), cx => this.closeFind(cx), { size: 26 }));
  }

  // "To {agent}", the way to change it, and the list of local agents to choose from.
  recipientRow(k, tab, id, all, target) {
    const context = this.noteContext(tab, id), picked = context.target, open = context.picker;
    const name = target ? `To ${agentName(target)}` : picked ? `${agentName(picked)} is unavailable` : "No local agent available";
    const tabName = cleanText(target?.tab_name, 44);
    const hint = target ? "" : all.length ? "Choose another local agent to send this note."
      : "Start a local agent in this space to send notes. You can queue or copy a draft meanwhile.";
    const list = open && all.length > 0;
    const listHeight = Math.min(RECIPIENT_MAX, 2 * RECIPIENT_PADDING + all.length * (RECIPIENT_ROW + RECIPIENT_GAP));
    const el = v_flex().flex_none().gap(4).pl(9).pr(3).py(2)
      .child(h_flex().h(28).gap(8).items_center()
        .child(div().flex_1().min_w(0).truncate().font_medium().child(name + (tabName && tabName !== agentName(target) ? ` · ${tabName}` : "")))
        .when(open || all.length > Number(Boolean(target)), (row) => row.child(textButton(k, "browser-recipient", open ? "Close recipients"
          : target ? "Change recipient" : "Choose recipient", (cx) => {
            if (!this.ownsSelection(tab) || space() !== id || noteBusy(context)) return;
            context.picker = !open;
            cx.notify();
          }, { kind: "ghost", disabled: this.sending }))))
      .when(Boolean(hint), (el) => el.child(div().pr(6).text_size(12).text_color(k.muted).child(hint)))
      .when(list, (el) => el.child(scrollRows("browser-recipient-list", all.length,
        RECIPIENT_ROW, RECIPIENT_MAX, RECIPIENT_GAP, 2 * RECIPIENT_PADDING)
        .p(RECIPIENT_PADDING).gap(RECIPIENT_GAP).rounded(12).bg(k.well)
        .children(all.map((agent) => {
          const label = agentName(agent), detail = cleanText(agent.tab_name, 44);
          const chosen = agent.address === target?.address;
          return h_flex().id("browser-recipient-" + agent.address).role("button")
            .accessibility_label(`${label}${detail && detail !== label ? `, ${detail}` : ""}, ${agent.address}${chosen ? ", selected" : ""}`)
            .h(RECIPIENT_ROW).px(10).gap(10).flex_none().rounded(9).items_center()
            .when(chosen, (row) => row.bg(k.pill))
            .cursor_pointer().hover((row) => row.bg(chosen ? k.pill : k.hover))
            .on_click((_event, cx) => this.chooseRecipient(cx, tab, id, agent.address))
            .child(div().flex_1().min_w(0).truncate().child(label + (detail && detail !== label ? ` · ${detail}` : "")))
            .child(div().flex_none().font_family(MONO).text_size(11).text_color(k.muted).child(agent.address));
        }))));
    // The hint wraps in the 300 px menu: about 40 characters, 19 px, a line.
    return [el, 4 + 28 + (hint ? 4 + 19 * Math.ceil(hint.length / 40) : 0) + (list ? 4 + listHeight : 0)];
  }

  // The queue behind Send ▾: the recipient, the queued notes, and what to do with them.
  notes(k) {
    const tab = this.tab, id = this.currentSpace(), context = this.noteContext(tab, id);
    const all = this.recipients(id), target = this.recipient(all, id, tab);
    const pins = this.pins(id, tab), batch = this.batch(id, tab), chosen = this.onlyPinId(id, tab);
    const eligible = batch.filter((pin) => this.pinMatches(pin, tab, target));
    const recovery = batch.filter((pin) => !eligible.includes(pin));
    const { draft, picker, reviewing, sending } = context;
    const sendDisabled = !target || noteBusy(context) || picker;
    const current = () => this.ownsSelection(tab) && space() === id;
    const [recipient, recipientHeight] = this.recipientRow(k, tab, id, all, target);
    const full = pins.length >= MAX_PINS, listHeight = Math.min(PIN_MAX, pins.length * (PIN_ROW + 1));
    const [review, reviewHeight] = reviewing && batch.length && !draft ? this.review(k, batch, current) : [null, 0];
    const sendLabel = `Send ${eligible.length} queued ${eligible.length === 1 ? "note" : "notes"} to ${agentName(target)}`;
    const assign = Boolean(target && recovery.length), sendQueued = Boolean(target && eligible.length);
    const wide = el => el.w_full();
    const el = v_flex().flex_none().gap(4)
      .child(recipient)
      .when(full, (el) => el.child(h_flex().gap(10).px(12).py(10).items_center().rounded(10)
        .bg(k.status.blocked.bg).text_size(12).text_color(k.status.blocked.fg)
        .child(icon(kx("warn"))).child(div().flex_1().min_w(0).child("Queue full in this space. Remove a queued note or send directly."))))
      .when(pins.length > 0, (el) => el
        .child(div().h(18).px(9).flex_none().text_size(12).text_color(k.muted).child(`${pins.length} queued`))
        .child(scrollRows("browser-pin-list", pins.length, PIN_ROW, PIN_MAX, 1).gap(1)
          .children(pins.map((pin, i) => h_flex().id(pin.id).h(PIN_ROW).flex_none().pl(9).pr(2).gap(10).items_center().rounded(9)
            .when(chosen === pin.id, (row) => row.bg(k.hover))
            .child(h_flex().size(18).flex_none().items_center().justify_center().rounded(6).bg(k.accent_text_soft)
              .text_color(k.accent_text).font_family(MONO).font_semibold().text_size(10.5).child(String(pin.number || i + 1)))
            .child(div().id("browser-select-" + pin.id).role("button").accessibility_label("Select note " + (i + 1)).flex_1().min_w(0).truncate()
              .cursor_pointer().on_click((_event, cx) => { if (current()) this.selectPin(chosen === pin.id ? null : pin.id, cx); }).child(pin.note || pinLabel(pin)))
            .when(!this.pinMatches(pin, tab, target), (row) => row.child(div().max_w(110).flex_none().truncate().text_size(12).text_color(k.muted)
              .child(pin.delivery?.target ? `For ${agentName(pin.delivery.target)}` : "Unassigned")))
            .when(Array.isArray(pin.filePaths) && pin.filePaths.length > 0, row => row.child(div().flex_none().text_size(11).text_color(k.text_secondary)
              .tooltip(pin.filePaths.join("\n")).child(pathCount(pin.filePaths))))
            .when(Boolean(filingScreenshot(pin)), (row) => row.child(div().flex_none().px(7).py(1).rounded(8).bg(k.pill)
              .text_size(11).text_color(k.muted).child("PNG")))
            .child(iconControl(k, "browser-edit-" + pin.id, "Edit note " + (i + 1), hero("pencil-square"),
              (cx) => { if (current()) this.editPin(pin.id, cx); }, { size: 24, disabled: Boolean(draft || sending) }))
            .child(iconControl(k, "browser-remove-" + pin.id, "Remove note " + (i + 1), hero("x-mark"),
              (cx) => { if (current()) this.removePin(pin.id, cx); }, { size: 24 })))))
        // All notes and Review draft share a line; Assign and Send take the menu's width.
        .when(!draft, (el) => el.child(v_flex().pt(4).px(4).gap(4)
          .child(h_flex().gap(4).items_center().justify_end()
            .when(Boolean(chosen), row => row.child(textButton(k, "browser-note-all", "All notes",
              (cx) => { if (current()) this.selectPin(null, cx); }, { kind: "ghost" })))
            .child(textButton(k, "browser-review", "Review draft", (cx) => {
              if (current()) { context.reviewing = !context.reviewing; cx.notify(); }
            }, { kind: reviewing ? "secondary" : "ghost", active: reviewing, disabled: !batch.length })))
          .when(assign, col => col.child(wide(textButton(k, "browser-assign-notes",
            `Assign ${recovery.length} queued ${recovery.length === 1 ? "note" : "notes"} to ${agentName(target)}`,
            (cx) => this.assignQueued(cx, tab, id, target, recovery), { disabled: sendDisabled }))))
          .when(sendQueued, col => col.child(wide(textButton(k, "browser-queue-send", sendLabel,
            (cx) => this.send(cx, tab, id, target, eligible, eligible), { kind: "primary", path: kx("send"), disabled: sendDisabled })))))))
      .when(Boolean(review), (el) => el.child(review));
    const actions = draft ? 0 : 4 + 4 + 26 + 30 * (Number(assign) + Number(sendQueued));
    return [el, recipientHeight + (full ? 4 + 38 : 0) + (pins.length ? 4 + 18 + 4 + listHeight + actions : 0) + (review ? 4 + reviewHeight : 0)];
  }

  review(k, batch, current) {
    const lines = noteMessage(batch, { session: this.tab.session }).split("\n"), listHeight = Math.min(DRAFT_MAX, 20 + lines.length * DRAFT_LINE);
    // The words wrap to two 19 px lines above the draft; Copy draft sits under it.
    return [v_flex().flex_none().gap(8).p(12).rounded(12).bg(k.card)
      .child(div().text_size(12).text_color(k.text_secondary).child("Nothing has been sent. Copy this to paste it yourself."))
      .child(scrollRows("browser-draft-scroll", lines.length, DRAFT_LINE, DRAFT_MAX, 0, 20).px(12).py(10).rounded(10).bg(k.well)
        .children(lines.map((line) => div().h(DRAFT_LINE).flex_none().truncate().font_family(MONO).text_size(11.5)
          .text_color(k.foreground).child(line || " "))))
      .child(h_flex().justify_end()
        .child(textButton(k, "browser-copy-draft", "Copy draft", (cx) => { if (current()) this.copyDraft(cx, batch); }))),
    24 + 38 + 8 + listHeight + 8 + 26];
  }

  // Console and Network snapshots under the page, newest first.
  diagnostics(k) {
    const kind = this.diagnostic;
    const { logs = [], diagnosticError } = this.tab;
    const source = (id, label) => h_flex().id("browser-diagnostics-" + id).role("button").accessibility_label(label)
      .h(26).px(10).flex_none().items_center().rounded(9).text_color(kind === id ? k.foreground : k.text_secondary)
      .when(kind === id, el => el.bg(k.pill))
      .when(kind !== id, el => activateButton(el.cursor_pointer().hover(s => s.text_color(k.foreground)), (cx) => this.diagnose(id, cx), k))
      .child(label);
    const cached = this.tab._diagRows;
    const rows = cached?.kind === kind && cached.logs === logs ? cached.rows : (this.tab._diagRows = {
      kind, logs,
      rows: logs.map(entry => kind === "console"
        ? { failed: /error/i.test(entry.level ?? ""), badge: cleanText(entry.level, 12), method: "", text: cleanText(entry.text, 220), okStatus: false }
        : { failed: Boolean(entry.error) || Number(entry.status) >= 400, badge: String(entry.status ?? ""), method: cleanText(entry.method, 12),
            text: cleanText([entry.error, entry.url].filter(Boolean).join("  "), 220), okStatus: Boolean(entry.status) }),
    }).rows;
    return v_flex().id("browser-diagnostics").flex_none().pt(4).pb(8).border_t_1().border_color(k.border)
      .child(h_flex().h(34).px(10).gap(2).items_center()
        .child(source("console", "Console")).child(source("network", "Network"))
        .child(div().flex_1().min_w(0))
        .child(textButton(k, "browser-diagnostics-restart", "Restart preview", (cx) => this.command("restart", cx),
          { kind: "ghost", path: hero("arrow-path") })))
      .child(h_flex().h(30).pl(18).pr(10).gap(4).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(diagnosticError ? k.failed_text : k.muted)
          .child(diagnosticError || (rows.length ? "Most recent first" : "No entries")))
        .child(textButton(k, "browser-refresh-logs", "Refresh", (cx) => this.diagnose(kind, cx), { kind: "ghost" }))
        .child(iconControl(k, "browser-close-logs", "Close diagnostics", hero("x-mark"), (cx) => { this.diagnostic = null; cx.notify(); }, { size: 24 })))
      .when(rows.length > 0, (el) => el.child(scrollRows("browser-diagnostics-list", rows.length, LOG_ROW, LOG_MAX).px(18)
        .children(rows.map((entry, index) => h_flex().id("browser-log-" + index).h(LOG_ROW).flex_none().gap(10).items_center()
          .font_family(MONO).text_size(11.5)
          .child(div().w(kind === "console" ? 44 : 30).flex_none().truncate()
            .text_color(entry.failed ? k.failed_text : entry.okStatus ? k.done : k.muted)
            .child(entry.badge))
          .when(kind === "network", row => row.child(div().w(40).flex_none().truncate().text_color(k.muted).child(entry.method)))
          .child(div().flex_1().min_w(0).truncate().text_color(k.text_secondary)
            .child(entry.text))))));
  }

  copySetupText(key, value, cx) {
    cx.write_to_clipboard(value);
    this.setupCopied = key;
    cx.notify();
    cx.timer.after(1800, cx => {
      if (this.setupCopied === key) {
        this.setupCopied = null;
        cx.notify();
      }
    });
  }

  openSetupLink(url, cx) {
    if (!/^https:\/\//i.test(url)) return;
    const platform = window()?.platform ?? "windows";
    const [cmd, args] = platform === "windows"
      ? ["rundll32.exe", ["url.dll,FileProtocolHandler", url]]
      : platform === "macos"
        ? ["open", [url]]
        : ["xdg-open", [url]];
    if (typeof herdr.exec !== "function") {
      this.copySetupText("link", url, cx);
      return;
    }
    cx.spawn(async cx => {
      try {
        const res = await herdr.exec(cmd, args);
        if (res && res.code !== 0) this.copySetupText("link", url, cx);
      } catch {
        this.copySetupText("link", url, cx);
      }
    });
  }

  // Missing native runtime / setup guidance card drawn in Kavex's design tokens.
  runtimeSetupCard(k, setup) {
    const copiedCmd = this.setupCopied === "command";
    const copiedDetail = this.setupCopied === "detail";
    const copiedLink = this.setupCopied === "link";
    return v_flex().id("browser-runtime-setup").size_full().min_h(0).overflow_y_scrollbar().px(22).py(24)
      .child(h_flex().w_full().justify_center()
        .child(v_flex().id("browser-runtime-card").w_full().max_w(480).p(18).gap(14)
          .rounded(16).bg(k.card).border_1().border_color(k.card_border)
          .child(h_flex().w_full().gap(12).items_start()
            .child(h_flex().size(36).flex_none().items_center().justify_center().rounded(12)
              .bg(k.status.blocked.bg).text_color(k.status.blocked.fg)
              .child(icon(kx("warn"))))
            .child(v_flex().flex_1().min_w(0).gap(4)
              .child(h_flex().gap(6).items_center()
                .child(h_flex().h(18).px(7).gap(5).flex_none().items_center().rounded(9)
                  .bg(k.status.blocked.bg).text_color(k.status.blocked.fg)
                  .font_family(MONO).text_size(10).font_medium()
                  .child(div().size(5).flex_none().rounded(3).bg(k.status.blocked.dot))
                  .child(setup.badge)))
              .child(div().text_size(15).font_semibold().text_color(k.foreground).child(setup.title))
              .child(div().text_size(12.5).line_height("18px").text_color(k.text_secondary).child(setup.summary))))
          .when(Boolean(setup.missing), el => el.child(h_flex().w_full().px(12).py(9).gap(10).items_center().rounded(10).bg(k.well)
            .child(div().flex_none().text_size(12).text_color(k.muted).child("Missing"))
            .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(12).font_medium().text_color(k.foreground)
              .tooltip(setup.missing).child(setup.missing))))
          .child(v_flex().w_full().p(12).gap(10).rounded(12).bg(k.well)
            .child(div().text_size(12).font_semibold().text_color(k.label).child("How to add it"))
            .child(v_flex().w_full().gap(7).children(setup.steps.map((step, i) =>
              h_flex().w_full().gap(8).items_start()
                .child(h_flex().size(18).mt(1).flex_none().items_center().justify_center().rounded(6)
                  .bg(k.accent_text_soft).text_color(k.accent_text)
                  .font_family(MONO).font_semibold().text_size(10.5).child(String(i + 1)))
                .child(div().flex_1().min_w(0).text_size(12.5).line_height("18px").text_color(k.text_secondary).child(step)))))
            .when(Boolean(setup.command), el => el.child(v_flex().w_full().gap(5)
              .when(Boolean(setup.commandLabel), box => box.child(div().text_size(11.5).text_color(k.muted).child(setup.commandLabel)))
              .child(h_flex().w_full().pl(10).pr(6).py(7).gap(8).items_center().rounded(9)
                .bg(k.panel).border_1().border_color(k.border)
                .child(div().flex_1().min_w(0).font_family(MONO).text_size(11.5).line_height("17px")
                  .text_color(k.foreground).child(setup.command))
                .child(textButton(k, "browser-setup-copy", copiedCmd ? "Copied" : "Copy",
                  cx => this.copySetupText("command", setup.command, cx),
                  { kind: "secondary", path: copiedCmd ? kx("check") : undefined })))))
            .when(Boolean(setup.altNote), el => el.child(div().text_size(11.5).line_height("17px").text_color(k.muted).child(setup.altNote))))
          .child(h_flex().w_full().gap(8).items_center().flex_wrap()
            .child(textButton(k, "browser-retry", "Try again", cx => this.retry(cx), { kind: "primary", large: true }))
            .when(Boolean(setup.downloadUrl), row => row.child(textButton(k, "browser-setup-download",
              copiedLink ? "Link copied" : (setup.downloadLabel ?? "Download"),
              cx => this.openSetupLink(setup.downloadUrl, cx),
              { kind: "secondary", large: true, path: copiedLink ? kx("check") : undefined })))
            .child(textButton(k, "browser-setup-copy-error", copiedDetail ? "Copied details" : "Copy details",
              cx => this.copySetupText("detail", setup.detail, cx),
              { kind: "ghost", large: true, path: copiedDetail ? kx("check") : undefined })))
          .child(div().w_full().pt(8).border_t_1().border_color(k.border)
            .font_family(MONO).text_size(11).line_height("16px").text_color(k.muted).child(setup.detail))));
  }

  // Couldn't open the page: why, the error itself, and Try again. A missing native runtime or
  // helper failure gets a guided setup card in Kavex's design tokens.
  pageError(k, error) {
    const setup = describeRuntimeError(error, window()?.platform ?? "windows") ?? this.remoteSetup(error);
    if (setup) return this.runtimeSetupCard(k, setup);
    const retry = h_flex().child(textButton(k, "browser-retry", "Try again", cx => this.retry(cx), { kind: "primary", large: true }));
    const remote = this.forwards.remote(this.tab, this.page.url);
    const hint = remote ? `Check that the server is running on ${remote.machine}, then try again.` : errorHint(error);
    return v_flex().gap(8).pt(26).px(22).pb(30)
      .child(div().text_size(15).font_semibold().child("Couldn't open this page"))
      .when(Boolean(hint), el => el.child(div().text_color(k.text_secondary).child(hint)))
      .child(div().font_family(MONO).text_size(11.5).text_color(k.muted).child(error))
      .child(retry);
  }

  // Without `hc forward`, a localhost page of a space on another machine loads here and fails.
  remoteSetup(error) {
    const machine = this.machineFor(this.tab);
    const target = machine && this.forwards.supported === false && loopbackTarget(this.page.url || this.lastAddress);
    if (!target) return null;
    return { badge: machine, title: `This page runs on ${machine}`,
      summary: `Browser shows pages on this computer, and this herdr-core can't forward ${target.authority} from ${machine} yet.`,
      steps: ["Run this in a terminal on this computer and leave it open.", "Click Try again."],
      command: this.forwards.tunnel(machine, target), commandLabel: `Forward port ${target.port} from ${machine}`, detail: error };
  }

  emptyState(k, servers) {
    const room = () => (this.previewSize?.height ?? 400) / (herdr.settings().zoom || 1) - 120;
    return v_flex().gap(6).pt(26).px(22).pb(40)
      .child(div().text_size(15).font_semibold().child("Open a development preview"))
      .child(div().text_color(k.text_secondary).child(servers.length
        ? `Choose a server running on ${this.serversOn ?? "this computer"}, or enter an address above.`
        : "Start your server, then enter its address above."))
      .when(servers.length > 0, el => el.child(scrollRows("browser-servers", servers.length, SERVER_ROW,
        Math.max(3 * SERVER_ROW, room())).mt(8).children(servers.map(server => this.serverRow(k, server, false)))));
  }

  serverView() {
    if (this.page.inspecting) return null;
    if (!this.started && !this.page.error) return "start";
    return this.addressFocused ? "menu" : null;
  }

  wantsServers() {
    if (typeof herdr.exec !== "function" || !this.serverView() || this.dockHidden()) return false;
    const host = props();
    if (!host?.browserTab && !host?.pane) return true;
    const tab = focused()?.tab;
    return panes().some(pane => pane.mod === "browser" && pane.tab === tab);
  }

  // Every 3 s while the window is focused and every 15 s while it isn't; render starts a new
  // run when focus comes back, and the old run's timer then ends it.
  pollServers(cx, run) {
    if (run !== this.serverPoll) return;
    if (!this.wantsServers()) { this.serverPoll = null; return; }
    cx.spawn(async cx => {
      let found = null, on = null;
      try {
        // A space on another machine lists that machine's servers, which open through a forward.
        const machine = this.machineFor(this.tab);
        on = machine && await this.forwards.check() ? machine : null;
        found = on ? await findServers("linux", (cmd, args) => herdr.exec(cmd, args, { on }), null, [])
          : await findServers(window()?.platform, herdr.exec, herdr.systemSnapshot, terminals());
      } catch {}
      if (found && (JSON.stringify(found) !== JSON.stringify(this.servers) || on !== this.serversOn)) {
        this.servers = found;
        this.serversOn = on;
        cx.notify();
      }
      run.active = window()?.active !== false;
      cx.timer.after(found && run.active ? SERVER_POLL : SERVER_SLOW, cx => this.pollServers(cx, run));
    });
  }

  // This Browser's terminal first, then its space, other Kavex terminals, then the rest.
  serverRows() {
    const machine = this.forwards.supported && this.machineFor(this.tab);
    if (!this.servers?.length || (machine || null) !== (this.serversOn ?? null)) return [];
    let owner = [];
    try { owner = JSON.parse(this.owner); } catch {}
    const tabs = new Map(spaces().flatMap(item => (item.tabs ?? []).map(tab => [tab.id, { space: item, tab }])));
    const paneTabs = new Map(panes().filter(pane => pane.terminal).map(pane => [pane.terminal, pane.tab]));
    return this.servers.map(server => {
      const chain = server.chain ?? [], place = chain.map(address => tabs.get(paneTabs.get(address))).find(Boolean);
      const rank = chain.includes(owner[1]) ? 0 : place?.space.id === owner[0] ? 1 : chain.length ? 2 : 3;
      const where = place ? [place.space.name, place.tab.named ? place.tab.name : ""].filter(Boolean).join(" · ") : server.via ?? "";
      return { ...server, rank, where };
    }).sort((a, b) => a.rank - b.rank || a.port - b.port);
  }

  serverMenuRows() {
    if (this.serverView() !== "menu" || this.serverMenuClosed || this.noteContext().menu || this.deviceMenu) return [];
    const typed = this.tab.editingAddress ? this.addressInput.value().trim().toLowerCase().replace(/^https?:\/\//, "") : "";
    return this.serverRows().filter(server => !typed || `localhost:${server.port}`.includes(typed) || server.name.toLowerCase().includes(typed));
  }

  // The address field's Up, Down, Enter and Escape, bound at its depth so they reach the open menu.
  serverKey(key, cx) {
    const rows = this.serverMenuRows(), at = rows.findIndex(server => server.port === this.serverPick);
    if (key === "enter") {
      if (at < 0) this.go(cx);
      else this.openServer(rows[at].port, false, cx);
    } else if (key === "escape") {
      if (!rows.length) return this.key({ key: "escape", modifiers: {} }, cx);
      this.serverMenuClosed = true;
      this.serverPick = null;
    } else if (rows.length) {
      this.serverPick = rows[key === "down" ? (at + 1) % rows.length : at < 1 ? rows.length - 1 : at - 1].port;
    } else {
      const end = key === "down" ? this.addressInput.value().length : 0;
      this.addressInput.set_selected_range({ start: end, end });
    }
    cx.notify();
  }

  openServer(port, background, cx) {
    const url = `http://localhost:${port}/`;
    if (background) this.go(cx, url, false, this.addTab(cx, false));
    else this.go(cx, url);
  }

  serverRow(k, server, menu) {
    const address = `localhost:${server.port}`, mac = window()?.platform === "macos";
    const apart = event => Boolean(mac ? event?.modifiers?.platform : event?.modifiers?.control);
    const open = (background, cx) => { cx.stop_propagation(); this.openServer(server.port, background, cx); };
    const row = h_flex().id(`browser-server-${menu ? "menu" : "start"}-${server.port}`).role("button")
      .accessibility_label(`Open ${address}, ${server.name}${server.where ? `, ${server.where}` : ""}`)
      .tooltip(`Open ${address} · ${mac ? "Cmd" : "Ctrl"}-click or middle-click for a new tab`)
      .h(SERVER_ROW).px(10).gap(10).flex_none().min_w(0).items_center().rounded(9).cursor_pointer().hover(s => s.bg(k.hover))
      .when(menu && server.port === this.serverPick, el => el.bg(k.pill))
      .child(icon(hero("server-stack")).text_color(k.muted))
      .child(div().flex_none().font_family(MONO).text_size(12).text_color(k.foreground).child(address))
      .child(div().flex_1().min_w(0).truncate().text_color(k.text_secondary).child(server.name))
      .when(Boolean(server.where), el => el.child(div().max_w("45%").min_w(0).truncate().text_size(12).text_color(k.muted).child(server.where)));
    // The address keeps focus under its menu: act on the press, before anything can blur it.
    if (menu) return row.on_mouse_down("left", (event, cx) => open(apart(event), cx)).on_mouse_down("middle", (_event, cx) => open(true, cx));
    return row.tab_index(0).focus(style => style.border_2().border_color(k.foreground))
      .on_key_down((event, cx) => { if (event.key === "enter" || event.key === "space") open(false, cx); })
      .on_click((event, cx) => open(apart(event), cx))
      .on_mouse_up("middle", (_event, cx) => open(true, cx));
  }

  serverMenu(k, servers) {
    const left = this.narrowChrome ? 102 : 106;
    const width = Math.max(1, Math.min(420, (this.bodyWidth ?? this.chromeWidth ?? 512) - left - 8));
    return pageOverlay(v_flex().id("browser-server-menu")).absolute().top(4).left(left).w(width).p(6)
      .rounded(14).bg(popoverOn(k, k.well)).shadow_md().accessibility_label("Running servers")
      .child(div().h(22).px(10).flex_none().text_size(12).text_color(k.muted).child(`Running on ${this.serversOn ?? "this computer"}`))
      .child(scrollRows("browser-server-menu-list", servers.length, SERVER_ROW, 6 * SERVER_ROW)
        .children(servers.map(server => this.serverRow(k, server, true))));
  }

  render(cx) {
    // Every copy, this one included, reloads its pages after the shared profile is cleared.
    const cleared = shared(CLEARED);
    if (cleared !== this.cleared) {
      this.cleared = cleared;
      cx.timer.after(0, cx => this.reloadPages(cx));
    }
    const id = space();
    const owner = this.selectedOwner(id);
    if (owner !== this.owner) {
      if (this.switching !== owner) {
        this.switching = owner;
        cx.timer.after(0, cx => {
          this.switching = null;
          const id = space();
          this.switchContext(this.selectedOwner(id), id, cx);
        });
      }
      // Never paint another context's page while the selection change lands.
      return div().size_full();
    }
    if (this.restoreOnShow === this.tab && !this.dockHidden()) {
      const tab = this.tab;
      this.restoreOnShow = null;
      cx.timer.after(0, cx => {
        if (this.ownsSelection(tab) && !tab.started) this.restoreAddress(cx);
      });
    }
    this.forgetClosedSpaces();
    if (this.forwards.size) this.releaseClosedSpaces();
    if (this.wantsServers() && (!this.serverPoll || (window()?.active !== false && !this.serverPoll.active))) {
      const run = this.serverPoll = { active: true };
      cx.timer.after(0, cx => this.pollServers(cx, run));
    }
    this._frame = { id, tab: this.tab, recipients: null, pins: null };
    try {
      const k = this.themeLook(), context = this.noteContext(this.tab, id), design = this.page.inspecting;
      const servers = this.serverView() === "start" ? this.serverRows() : [], menuServers = this.serverMenuRows();
      const draft = context.draft ?? null, error = this.page.error;
      const responsive = this.tab.devicePreview, dock = this.devtoolsSurface;
      const showDock = this.tab.devtoolsWanted;
      const toolError = this.tab.devtoolsError || this.tab.deviceError;
      const notice = (design && this.captureError) || ((design || context.feedback?.error) && context.feedback?.text);
      const picked = this.designAnchor, layout = this.composeLayout(draft, context);
      // The page and size observers use window pixels. Script lengths scale
      // with app zoom, while percentages returned by noteAnchor do not.
      this._lastAnchorHeight = layout ? this.noteSize?.height ?? 50 * layout.scale : 0;
      this._lastAnchorWidth = layout ? layout.width * layout.scale : NOTE_WIDTH;
      const vp = picked?.geometry?.viewport, device = this.tab.device;
      const zoom = responsive ? this.deviceZoom : undefined;
      const resizeDevice = responsive && device.preset === "responsive" && !error;
      const place = height => design && !error && picked?.tab === this.tab && picked.space === id
        && picked.pin === draft?.pin.id && (!responsive || (vp?.width === device.width && vp?.height === device.height))
        && noteAnchor(picked.geometry, this.previewSize, height, zoom, this._lastAnchorWidth);
      const anchor = draft && place(this._lastAnchorHeight);
      // Keep the same wrapping width if a tall card has to dock. Otherwise
      // a wider, shorter dock can immediately fit back on the page and oscillate.
      const dockWidth = draft && !anchor && place(1)?.width;
      const frame = v_flex().id("browser-page-frame").relative().size_full().min_h(0).min_w(0).overflow_hidden()
        .when(responsive, el => el.bg(k.well))
        .on_size_change((size, cx) => {
          this.previewSize = size;
          if (this.draft) this.fitNoteRows(this.draft);
          if (resizeDevice || this.draft || this.deviceMenu === "scale") cx.notify();
        })
        .child(error ? this.pageError(k, error) : this.started ? BrowserSurface.new(this.tab.id).size_full() : this.emptyState(k, servers))
        .when(resizeDevice, el => el.children(this.gripElements(k)))
        .when(this.find?.tab === this.tab && !design && !error && this.started, el => el.child(this.findBar(k)))
        .when(Boolean(this.tab.dialog) && this.started && !error, el => el.child(this.dialogCard(k, this.tab.dialog)))
        .when(Boolean(draft && (design || draft.editing)), el => el.child(pageOverlay(div().id(anchor ? "browser-anchored-editor" : "browser-note-dock")).absolute()
          .flex_none()
          .when(Boolean(anchor), el => el.left(anchor.left).w(anchor.width)
            .when(anchor.below, el => el.top(anchor.offset)).when(!anchor.below, el => el.bottom(anchor.offset)))
          .when(!anchor, el => el.right(8).bottom(8).w(dockWidth ?? layout.width).max_w("95%"))
          .on_size_change((size, cx) => {
            if (this.noteSize?.height === size.height && this.noteSize.width === size.width) return;
            this.noteSize = size;
            cx.notify();
          })
          // GPUI paints borders after children. Keep the editor's border
          // below the drop target by putting them in sibling layers.
          .child(div().w_full().flex_none().rounded(14).bg(k.popover).border_1().border_color(k.border)
            .shadow_lg().overflow_hidden().child(this.compactNote(k, draft, layout)))
          .child(this.fileDropHint(k, layout, ({ paths }, cx) => {
            cx.stop_propagation();
            this.updateFiles(draft, [...draft.filePaths, ...paths], cx);
          }))));
      const viewport = v_flex().id("browser-viewport").relative().flex_1().min_h(0).min_w(0).overflow_hidden()
        .on_size_change(({ width, height }, cx) => {
          this.bodyWidth = width;
          this.bodyHeight = height;
          if (showDock || this.deviceMenu || this.noteContext().menu) cx.notify();
        })
        .child(h_flex().id("browser-split").size_full().min_w(0).min_h(0).overflow_hidden()
          .child(div().id("browser-preview-pane").h_full().flex_1().min_w(0).min_h(0).overflow_hidden().child(frame))
          .when(showDock, row => row.child(this.devtoolsSplitter(k))
            .child(div().id("browser-devtools-dock").accessibility_label("Chromium DevTools")
              .h_full().w(this.toolsWidth).min_w(0).flex_none().overflow_hidden().bg(k.well)
              .child(dock ? BrowserSurface.new(dock).size_full()
                : h_flex().size_full().items_center().justify_center().text_size(12).text_color(k.muted)
                  .child("Opening DevTools…")))))
        // GPUI clips the browser texture to a rectangle. These decorative corners round it into the
        // panel's 16 px corners, in the window color around the panel; they sit below the controls
        // and don't install pointer handlers.
        .when(!design && !this.diagnostic && !showDock, el => el
          .child(svg(BROWSER_ICONS + "corner-left.svg").size(16).absolute().bottom(0).left(0).text_color(k.canvas ?? k.background))
          .child(svg(BROWSER_ICONS + "corner-right.svg").size(16).absolute().bottom(0).right(0).text_color(k.canvas ?? k.background)))
        .when(Boolean(context.menu), el => el
          .child(pageOverlay(div().id("browser-annotation-menu-backdrop").absolute().inset(0))
            .on_click((_event, cx) => {
              if (context.menu === "browser") this.dismissChromeMenu(cx);
              else this.annotationMenu(context.menu, cx);
            }))
          .child(this.inspectorMenu(k, context)))
        .when(Boolean(this.deviceMenu), el => el
          .child(pageOverlay(div().id("browser-device-menu-backdrop").absolute().inset(0))
            .on_click((_event, cx) => this.closeDeviceMenu(cx)))
          .child(this.devicePopup(k)))
        .when(menuServers.length > 0, el => el.child(this.serverMenu(k, menuServers)))
        .when(Boolean(this.dockDrag && showDock), el => el.child(this.devtoolsDragLayer()))
        .when(Boolean(this.deviceDrag && resizeDevice), el => el.child(this.deviceDragLayer()))
        .when(Boolean(toolError) && !this.deviceMenu, el => el.child(pageOverlay(h_flex().id("browser-tool-error"))
          .absolute().bottom(8).left(8).max_w("95%").pl(12).pr(4).py(4).gap(10).items_center().rounded(10)
          .bg(k.status.failed.bg).text_size(12).text_color(k.failed_text)
          .child(icon(kx("warn"))).child(div().min_w(0).truncate().tooltip(toolError).child(toolError))
          .child(iconControl(k, "browser-tool-dismiss", "Dismiss", hero("x-mark"), cx => {
            this.tab.devtoolsError = this.tab.deviceError = null;
            cx.notify();
          }, { size: 24, color: k.failed_text }))))
        .when(Boolean(this.downloadCard) && !(!context.menu && !draft && notice), el => el.child(this.downloadCardView(k)))
        .when(!context.menu && !draft && Boolean(notice), el =>
          el.child(pageOverlay(div().id("browser-note-notice")).absolute().bottom(8).right(8).max_w("95%").px(4).py(8)
            .rounded(14).bg(k.popover).shadow_md()
            .child(feedbackLine(k, { error: Boolean(this.captureError || context.feedback?.error), text: notice }, context.sending))));
      return v_flex().id("browser-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
        .on_action(REOPEN, (_e, cx) => this.reopenTab(cx))
        .size_full().min_h(0).min_w(0).overflow_hidden().rounded(16).bg(k.panel).text_color(k.foreground).text_size(13)
        .on_size_change(({ width }, cx) => { if (width !== this.chromeWidth) { this.chromeWidth = width; cx.notify(); } })
        .child(this.tabStrip(k))
        .child(this.toolbar(k))
        // Design mode frames everything below the address row in the accent. Its lower corners are
        // drawn again over the page: the accent band of the 12 px curve, then the panel outside it.
        .when(design, el => el.child(v_flex().id("browser-design-frame").relative().flex_1().min_h(0).min_w(0).mx(8).mb(8)
          .rounded(12).border_2().border_color(k.accent).overflow_hidden()
          .child(this.annotationHeader(k))
          .when(responsive, frame => frame.child(this.deviceToolbar(k)))
          .child(viewport)
          .when(Boolean(this.diagnostic), frame => frame.child(this.diagnostics(k)))
          .children(["left", "right"].flatMap(side => [
            svg(BROWSER_ICONS + `corner-${side}.svg`).size(10).absolute().bottom(0)[side](0).text_color(k.accent),
            svg(BROWSER_ICONS + `corner-${side}.svg`).size(12).absolute().bottom(-2)[side](-2).text_color(k.panel),
          ]))))
        .when(!design, el => el
          .when(responsive, panel => panel.child(this.deviceToolbar(k)))
          .child(viewport)
          .when(Boolean(this.diagnostic), panel => panel.child(this.diagnostics(k))));
    } finally {
      this._frame = null;
    }
  }
}
