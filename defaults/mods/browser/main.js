import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { BrowserSurface, browserActivate, browserRelease, browserRequest, browserNextEvent, browserFocus, browserRegion, agents, focused, spaces, window, props, shared, run, hc, theme, notify } from "herdr";
import { addressFor, cleanNote, cleanText, eligibleRecipients, errorHint, evidenceRect, makePin, makeRegionPin, MAX_PINS, noteMessage } from "./state.js";
import { noteAnchor } from "./note-anchor.js";

const EMPTY = { url: "", title: "", loading: false, canBack: false, canForward: false, error: null, inspecting: false };
const ICONS = "mods/workspace-chrome/icons/heroicons/";
const ADDRESS = "browser.last-address";
const QUEUE = "browser.notes";
const NOTE_CONTEXT = "KavexBrowserNote";
const SEND_NOTE = "kavex-browser-send-note";
const space = () => spaces().find((item) => item.active)?.id ?? "";
const agentName = (agent) => cleanText(agent?.program?.name || agent?.tab_name || agent?.address, 44) || "agent";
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
  started: false, ...saved, page: { ...EMPTY, ...saved.page }, commandId: 0, diagnosticId: 0,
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

const RECIPIENT_ROW = 24, RECIPIENT_GAP = 2, RECIPIENT_PADDING = 3, RECIPIENT_MAX = 110;

function control(t, id, label, action, opts = {}) {
  const { icon, active = false, disabled = false } = opts;
  return h_flex().id(id).role("button").accessibility_label(label).h(27).min_w(27).px(icon ? 5 : 8).gap(5).flex_none()
    .items_center().justify_center().rounded(6).text_size(11.5).font_medium()
    .text_color(disabled ? t.dim : active ? t.accent_foreground : t.foreground)
    .when(active, (el) => el.bg(t.accent))
    .when(!disabled, (el) => el.cursor_pointer().hover(s => active ? s.opacity(0.88) : s.bg(t.hover)).on_click((_event, cx) => action(cx)))
    .child(icon ? svg(ICONS + icon + ".svg").size(15) : label);
}

export default class Browser extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    const saved = readTabs();
    this.nextTabId = saved?.next ?? 0;
    this.tabs = saved?.tabs.map((tab) => makeTab(tab.id, tab.lastAddress, tab)) ?? [makeTab("preview", savedValue(ADDRESS))];
    this.tab = this.tabs.find((tab) => tab.id === saved?.active) ?? this.tabs[0];
    this.queue = readQueue();
    this.pendingPins = new Set();
    this.recipient();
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
  get sending() { return Boolean(this.noteContext().sending); }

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
    this.recipient(this.recipients(), id, tab);
    this.watch(tab, cx);
    if (activate) this.selectTab(tab, cx);
    else this.saveTabs();
    return tab;
  }

  selectTab(tab, cx) {
    if (tab.closed || tab === this.tab) return;
    this.cancelRegion();
    this.designAnchor = null;
    this.captureError = null;
    this.tab = tab;
    browserActivate(tab.id);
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
      if (!context.sending) context.draft?.input.release?.();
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
    if (tab === this.tab && (details.url !== tab.page.url || !details.inspecting)) this.cancelRegion();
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
    if (event?.event === "state") this.applyPage(event.data, tab);
    else if (tab !== this.tab) return;
    else if (event?.event === "escape") return this.key({ key: "escape", modifiers: {} }, cx);
    else if (event?.event === "shortcut") {
      if (event.data?.key === "l") this.focusAddress();
      else if (event.data?.key === "r" && this.started) this.retry(cx);
      else if (event.data?.key === "design") this.toggleDesign(cx);
      else return;
    } else if (event?.event === "region") return this.captureRegion(event.data?.rect, cx, event.data?.implicit);
    else if (event?.event === "error") this.page = { ...this.page, error: prettyError(event.data?.error ?? event.data), loading: false };
    else if (event?.event === "selection") {
      const selection = event.data;
      if (selection?.kind === "clear") this.designAnchor = null;
      else if (selection?.kind === "anchor" && this.designAnchor?.tab === tab) {
        this.designAnchor.geometry = selection;
      } else if (selection?.kind === "pick" && this.page.inspecting && !this.draft && !this.sending && !this.region && !this.capture) {
        const pin = makePin(selection, this.page.url || this.lastAddress, this.nextPinId());
        if (!pin) return;
        this.designAnchor = { tab, url: this.page.url, pin: pin.id, geometry: selection };
        this.editNote(pin, space(), false);
      } else if (selection?.kind === "pick" && this.page.inspecting && !this.designAnchor && selection.element) {
        this.clearDesignPick(cx, tab);
      } else return;
    } else return;
    cx.notify();
  }

  command(method, cx, params, tab = this.tab) {
    tab.started = true;
    const id = ++tab.commandId;
    if (["navigate", "back", "forward", "reload", "restart", "adopt"].includes(method)) {
      tab.page = { ...tab.page, error: null, loading: true };
      if (tab === this.tab) { this.designAnchor = null; this.cancelRegion(); }
    }
    if (method === "inspect") {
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
        if (method === "inspect" && params.enabled && tab === this.tab && !this.draft) this.focusPreview();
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
        const screenshot = await browserRequest(tab.id, "screenshot", { rect });
        if (capture !== this.capture || tab !== this.tab || space() !== capture.space) return;
        const pin = makeRegionPin(rect, screenshot, capture.url, capture.pin);
        if (!pin) throw new Error("The preview could not capture this region.");
        this.editNote(pin, capture.space, false);
      } catch (error) {
        if (capture === this.capture) this.captureError = prettyError(error);
      } finally {
        if (capture === this.capture) { this.capture = null; cx.notify(); }
      }
    });
  }

  editNote(pin, id, editing) {
    const tab = this.tab, context = this.noteContext(tab, id);
    this.recipient();
    context.reviewing = false;
    context.feedback = null;
    const input = TextareaState.new({ value: pin.note, placeholder: "Describe the change", rows: 2 });
    const draft = context.draft = { pin, space: id, editing, input };
    input.on("change", (_e, cx) => cx.notify());
    input.on("submit", (e, cx) => {
      if (e.secondary && !e.shift && tab === this.tab && this.draft === draft) this.savePin(cx);
    });
    input.focus();
  }

  editPin(id, cx) {
    const target = this.pins().find((pin) => pin.id === id);
    if (!target || this.draft || this.region || this.capture || this.sending) return;
    this.editNote(target, space(), true);
    cx.notify();
  }

  writePins(id, pins) {
    if (pins.length) this.queue.set(id, pins);
    else this.queue.delete(id);
    saveValue(QUEUE, JSON.stringify(Object.fromEntries(this.queue)));
  }

  draftPin(text = this.noteInput.value()) {
    return { ...this.draft.pin, note: cleanNote(text) };
  }

  cancelNote(cx) {
    if (this.sending) return;
    this.clearDesignPick(cx);
    const context = this.noteContext();
    context.draft?.input.release?.();
    context.draft = null;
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
    const { pin, space: id, editing } = this.draft, pins = this.storedPins(id);
    if (editing ? !pins.includes(pin) : pins.length >= MAX_PINS) return;
    const note = this.draftPin();
    if (!editing) {
      this.recipient();
      note.delivery = { tab: this.tab.noteScope, target: this.noteContext().target ?? null };
    }
    this.writePins(id, editing ? pins.map((item) => item === pin ? note : item) : [...pins, note]);
    this.saveTabs();
    this.cancelNote(cx);
  }

  removePin(id, cx) {
    if (this.sending || this.draft?.pin.id === id) return;
    const current = space(), pin = this.pins().find((pin) => pin.id === id);
    if (!pin) return;
    this.writePins(current, this.storedPins(current).filter((item) => item !== pin));
    const context = this.noteContext();
    if (context.onlyPin === id) context.onlyPin = null;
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
    cx.write_to_clipboard(noteMessage(notes));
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
    if (!context.target && all.length) context.target = targetFor(all[0]);
    return all.find((item) => item.address === context.target?.address) ?? null;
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
    cx.notify();
  }

  sendDraft(cx, tab, id, target, draft) {
    if (tab !== this.tab || space() !== id || this.draft !== draft || this.noteContext(tab, id).picker) return;
    const text = this.noteInput.value();
    if (!cleanNote(text)) return;
    this.send(cx, tab, id, target, [this.draftPin(text)], draft.editing ? [draft.pin] : [], { draft, text });
  }

  send(cx, tab, id, target, notes, queued, compose) {
    if (tab !== this.tab || space() !== id || !target || !notes.length) return;
    const context = this.noteContext(tab, id);
    if (context.sending || context.picker || (!compose && context.draft)) return;
    const picked = context.target;
    const recipient = this.recipients().find((agent) => agent.address === target.address);
    if (!recipient || (picked && picked.address !== target.address)) {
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
        const r = await hc(["send", recipient.address, noteMessage(notes)]);
        if (r.code !== 0) throw new Error(cleanText(r.stderr, 280) || "The agent didn't take the notes.");
        if (queued.length) {
          const left = this.storedPins(id).filter((note) => !queued.includes(note));
          this.writePins(id, left);
          if (context.onlyPin && !left.some((note) => note.id === context.onlyPin)) context.onlyPin = null;
        }
        let newerEdit = false;
        if (compose && context.draft === compose.draft) {
          newerEdit = compose.draft.input.value() !== compose.text;
          if (!newerEdit && tab === this.tab && space() === id && this.designAnchor?.pin === compose.draft.pin.id) {
            this.clearDesignPick(cx);
          }
          if (newerEdit) context.draft.editing = false;
          else {
            context.draft.input.release?.();
            context.draft = null;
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
    else if (shortcut && e.key === "l") this.focusAddress();
    else if (shortcut && e.key === "r" && this.started) this.retry(cx);
    else if (e.key === "escape") {
      const context = this.noteContext();
      if (context.picker) context.picker = false;
      else if (this.addressFocused) { this.displayAddress(this.tab.displayedAddress); this.focusPreview(); }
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

  tabStrip(t) {
    return h_flex().id("browser-tabs").h(34).flex_none().min_w(0).gap(4).px(6).items_center()
      .bg(t.surface).border_b_1().border_color(t.border)
      .child(h_flex().id("browser-tab-scroll").flex_1().min_w(0).h_full().gap(3).items_center().overflow_x_scroll()
        .children(this.tabs.map((tab) => {
          const title = cleanText(tab.page.title, 120) || tab.lastAddress || "New tab";
          const selected = tab === this.tab;
          return h_flex().h(27).min_w(74).max_w(175).flex_1().items_center().rounded(6)
            .bg(selected ? t.raised : t.surface)
            .child(div().id("browser-tab-" + tab.id).role("button").accessibility_label(title).tooltip(title)
              .flex_1().min_w(0).px(7).truncate().text_size(11.5).font_medium()
              .text_color(selected ? t.foreground : t.muted).cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_event, cx) => this.selectTab(tab, cx)).child(title))
            .child(control(t, "browser-tab-close-" + tab.id, "Close " + title, (cx) => this.closeTab(tab, cx), { icon: "x-mark" }));
        })))
      .child(control(t, "browser-new-tab", "+ New tab", (cx) => this.addTab(cx)));
  }

  toolbar(t) {
    const button = (id, label, action, opts) => control(t, id, label, action, opts);
    return v_flex().gap(4).p(6).flex_none().bg(t.surface)
      .child(h_flex().gap(5).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(13).child(this.page.title || "Browser"))
        .when(Boolean(this.page.loading), row => row.child(div().text_size(10.5).text_color(t.dim).child("Loading…")))
        .child(button("browser-inspect", "Design mode", (cx) => this.toggleDesign(cx), { active: this.page.inspecting, disabled: !this.page.url || this.page.loading || Boolean(this.page.error) }))
        .child(button("browser-close", "Close Browser", (cx) => this.close(cx), { icon: "x-mark" })))
      .child(h_flex().gap(3).items_center()
        .child(button("browser-back", "Back", (cx) => this.command("back", cx), { icon: "chevron-left", disabled: !this.page.canBack }))
        .child(button("browser-forward", "Forward", (cx) => this.command("forward", cx), { icon: "chevron-right", disabled: !this.page.canForward }))
        .child(this.page.loading
          ? button("browser-stop", "Stop loading", (cx) => this.command("stop", cx), { icon: "x-mark" })
          : button("browser-reload", "Reload", (cx) => this.retry(cx), { icon: "arrow-path", disabled: !this.started }))
        .child(Input.new(this.addressInput).h(27).min_w(0).flex_1().px(8).rounded(6).border_1()
          .border_color(this.addressFocused ? t.accent : t.input).bg(t.background).text_size(12).text_color(t.foreground))
        .child(button("browser-go", "Go", (cx) => this.go(cx))));
  }

  designStrip(t) {
    const instruction = this.region ? "Drag a rectangle over the page." : this.capture ? "Capturing region…"
      : this.captureError || (this.draft ? "Write and send your note." : "Point at an element and click to add a note.");
    return h_flex().gap(8).px(10).py(5).items_center().flex_none().bg(t.raised).border_t_1().border_color(t.border)
      .text_size(11).child(div().font_semibold().text_color(t.accent).child("DESIGN"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(instruction))
      .child(control(t, "browser-region", this.region ? "Cancel region" : "Region", (cx) => this.toggleRegion(cx), {
        active: this.region, disabled: Boolean(this.draft || this.capture || this.page.loading || this.sending),
      }));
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
            if (tab !== this.tab || space() !== id || context.sending) return;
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

  notes(t, placement) {
    const tab = this.tab, id = space(), context = this.noteContext(tab, id);
    const all = this.recipients(), target = this.recipient(all, id, tab);
    const pins = this.pins(id, tab), batch = this.batch(), chosen = this.onlyPinId();
    const eligible = batch.filter((pin) => this.pinMatches(pin, tab, target));
    const recovery = batch.filter((pin) => !eligible.includes(pin));
    const { draft, feedback, picker, reviewing, sending } = context;
    const queueFull = this.storedPins(id).length >= MAX_PINS;
    const sendLabel = (what) => sending ? "Sending…" : target
      ? `${what} to ${cleanText(agentName(target), 26)}` : what;
    const sendDisabled = !target || sending || picker;
    const needsAssignment = Boolean(draft?.editing && !this.pinMatches(draft.pin, tab, target));
    const draftDisabled = sendDisabled || needsAssignment || !cleanNote(draft?.input.value());
    const current = () => this.tab === tab && space() === id;
    const attached = placement === "page", separate = placement === "panel";
    return v_flex().flex_none().gap(5).p(7).bg(t.surface).border_t_1().border_color(t.border)
      .when(!separate || !draft, el => el.child(this.recipientRow(t, tab, id, all, target)))
      .when(Boolean(draft) && !separate, (el) => el
        .child(div().truncate().text_size(12).font_semibold().child(pinLabel(draft.pin)))
        .child(v_flex().key_context(NOTE_CONTEXT)
          .on_action(SEND_NOTE, (_event, cx) => {
            cx.stop_propagation();
            if (!draftDisabled) this.sendDraft(cx, tab, id, target, draft);
          })
          .child(Textarea.new(draft.input).w_full().h(49).rounded(6).bg(t.background).text_color(t.foreground).text_size(12)))
        .child(div().text_size(11).text_color(t.muted).child(needsAssignment ? "Save the edit, then assign the queued note before sending."
          : draftDisabled ? "Shift+Enter for a new line" : "Enter to send · Shift+Enter for a new line"))
        .when(queueFull && !draft.editing, (el) => el.child(div().text_size(11).text_color(t.muted).child("Queue full in this space. Remove a queued note or send directly.")))
        .child(h_flex().gap(4).flex_wrap().justify_end()
          .child(control(t, "browser-note-cancel", "Cancel", (cx) => {
            if (current() && this.draft === draft) this.cancelNote(cx);
          }, { disabled: sending }))
          .child(control(t, "browser-copy-note", "Copy draft", (cx) => {
            if (current() && this.draft === draft) this.copyDraft(cx, [this.draftPin()]);
          }))
          .child(control(t, "browser-note-add", draft.editing ? "Save note" : "Queue note", (cx) => {
            if (current() && this.draft === draft) this.savePin(cx);
          }, {
            disabled: sending || (queueFull && !draft.editing),
          }))
          .child(control(t, "browser-send-note", sendLabel("Send note"), (cx) => this.sendDraft(cx, tab, id, target, draft), {
            active: !draftDisabled, disabled: draftDisabled,
          }))))
      .when(!attached && pins.length > 0, (el) => el
        .child(div().text_size(11).text_color(t.muted).child(`${pins.length} queued`))
        .child(scrollRows("browser-pin-list", pins.length, 27, 112, 1).gap(1)
          .children(pins.map((pin, i) => h_flex().id(pin.id).items_center().gap(5).h(27).flex_none().text_size(11).rounded(5)
            .when(chosen === pin.id, (row) => row.bg(t.raised))
            .child(div().size(17).rounded(4).bg(t.accent).text_color(t.accent_foreground).text_center().child(String(i + 1)))
            .child(div().id("browser-select-" + pin.id).role("button").accessibility_label("Select note " + (i + 1)).flex_1().min_w(0).truncate()
              .cursor_pointer().on_click((_event, cx) => { if (current()) this.selectPin(chosen === pin.id ? null : pin.id, cx); }).child(pin.note || pinLabel(pin)))
            .when(!this.pinMatches(pin, tab, target), (el) => el.child(div().max_w(94).truncate().text_color(t.muted)
              .child(pin.delivery?.target ? `For ${agentName(pin.delivery.target)}` : "Unassigned")))
            .when(Boolean(pin.screenshot), (el) => el.child(div().text_color(t.dim).child("PNG")))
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
            (cx) => this.assignQueued(cx, tab, id, target, recovery), { disabled: sendDisabled })))
          .when(Boolean(eligible.length), row => row.child(control(t, "browser-send",
            sendLabel(eligible.length === 1 ? "Send queued note" : `Send ${eligible.length} queued notes`),
            (cx) => this.send(cx, tab, id, target, eligible, eligible), { active: !sendDisabled, disabled: sendDisabled }))))))
      .when(!attached && Boolean(reviewing && batch.length && !draft), (el) => el.child(this.review(t, batch, current)))
      .when(!separate && Boolean(feedback), (el) => el.child(div().text_size(11)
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
    return v_flex().bg(t.surface).border_t_1().border_color(t.border).flex_none().gap(4).p(6)
      .child(h_flex().gap(4)
        .child(control(t, "browser-console", "Console", (cx) => this.diagnose("console", cx), { active: kind === "console", disabled: !this.started }))
        .child(control(t, "browser-network", "Network", (cx) => this.diagnose("network", cx), { active: kind === "network", disabled: !this.started }))
        .child(div().flex_1())
        .child(control(t, "browser-restart", "Restart preview", (cx) => this.command("restart", cx), { disabled: !this.started })))
      .when(Boolean(kind), (el) => el
        .child(h_flex().px(3).items_center().gap(6)
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).text_size(11).child(diagnosticError || (logs.length ? "Most recent first" : "No entries")))
          .child(control(t, "browser-refresh-logs", "Refresh", (cx) => this.diagnose(kind, cx)))
          .child(control(t, "browser-close-logs", "Close diagnostics", (cx) => { this.diagnostic = null; cx.notify(); }, { icon: "x-mark" })))
        .when(logs.length > 0, (el) => el.child(scrollRows("browser-diagnostics-list", logs.length, 18, 108)
          .children(logs.map((entry, index) => div().id("browser-log-" + index).h(18).flex_none().truncate().px(3).py(2).text_size(10.5).font_family("monospace").text_color(t.muted)
            .child(kind === "console" ? cleanText(entry.level + "  " + entry.text, 220)
              : cleanText([entry.status || entry.error, entry.method, entry.url].filter(Boolean).join("  "), 220)))))));
  }

  anchoredNote(geometry) {
    const context = this.noteContext(), all = this.recipients(), target = this.recipient(all);
    const pickerHeight = context.picker && all.length
      ? Math.min(RECIPIENT_MAX, 2 * RECIPIENT_PADDING + all.length * (RECIPIENT_ROW + RECIPIENT_GAP)) + 3 : 0;
    const extraHeight = pickerHeight + (target ? 0 : 48) + (context.feedback ? 40 : 0)
      + (this.storedPins(space()).length >= MAX_PINS ? 36 : 0);
    return noteAnchor(geometry, this.previewSize, extraHeight);
  }

  render() {
    const t = theme(), hasNotes = this.page.inspecting || this.pins().length || this.draft?.space === space();
    const hint = this.page.error ? errorHint(this.page.error) : "";
    const picked = this.designAnchor;
    const anchor = this.page.inspecting && !this.page.error && picked?.tab === this.tab && this.draft?.space === space()
      && picked.pin === this.draft.pin.id && this.anchoredNote(picked.geometry);
    return v_flex().id("browser-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).min_w(0).overflow_hidden().rounded(10).bg(t.background).text_color(t.foreground)
      .child(this.tabStrip(t))
      .child(this.toolbar(t))
      .when(this.page.inspecting, el => el.child(this.designStrip(t)))
      .child(v_flex().id("browser-viewport").relative().flex_1().min_h(0).min_w(0).overflow_hidden()
        .on_size_change((size, cx) => { this.previewSize = size; if (this.designAnchor) cx.notify(); })
        .child(this.page.error
          ? v_flex().gap(8).p(14).child(div().text_size(14).font_semibold().child("Couldn't open this page"))
            .when(Boolean(hint), el => el.child(div().text_size(12).text_color(t.foreground).child(hint)))
            .child(div().text_size(12).text_color(t.muted).child(this.page.error))
            .child(h_flex().child(control(t, "browser-retry", "Try again", (cx) => this.retry(cx))))
          : this.started ? BrowserSurface.new(this.tab.id).size_full()
            : v_flex().gap(6).p(16).child(div().font_semibold().text_size(14).child("Open a development preview"))
              .child(div().text_size(12).text_color(t.dim).child("Start your server, then enter its address above.")))
        .when(Boolean(anchor), el => el.child(div().id("browser-anchored-editor").absolute()
          .left(anchor.left).w(anchor.width).h(anchor.height).flex_none()
          .when(anchor.below, el => el.top(anchor.offset)).when(!anchor.below, el => el.bottom(anchor.offset))
          .rounded(9).bg(t.surface).border_1().border_color(t.border).shadow_md().overflow_hidden()
          .on_scroll_wheel((_event, cx) => cx.stop_propagation())
          .child(div().id("browser-anchor-scroll").size_full().flex_none().overflow_y_scrollbar()
            .child(this.notes(t, "page"))))))
      .when(Boolean(hasNotes) && (!anchor || this.pins().length > 0), el => el.child(this.notes(t, anchor ? "panel" : undefined)))
      .child(this.diagnostics(t));
  }
}
