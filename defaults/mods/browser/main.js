import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, Input, InputState, Textarea, TextareaState } from "gpui-base";
import { BrowserSurface, browserRequest, browserNextEvent, browserFocus, browserRegion, agents, focused, spaces, window, props, shared, run, hc, theme, notify } from "herdr";
import { addressFor, cleanText, eligibleRecipients, errorHint, evidenceRect, makePin, makeRegionPin, MAX_PINS, noteMessage } from "./state.js";

const SESSION = "preview";
const EMPTY = { url: "", title: "", loading: false, canBack: false, canForward: false, error: null, inspecting: false };
const ICONS = "mods/workspace-chrome/icons/heroicons/";
const ADDRESS = "browser.last-address";
const QUEUE = "browser.notes";
const space = () => spaces().find((item) => item.active)?.id ?? "";
const agentName = (agent) => cleanText(agent?.program?.name || agent?.tab_name || agent?.address, 44) || "agent";
const pinLabel = (pin) => pin.kind === "region" ? "Screenshot region" : pin.selector || pin.tag;
const prettyError = (error) => cleanText(error?.message ?? String(error), 400) || "The browser didn't respond.";
const savedValue = (key) => {
  try { return localStorage.getItem(key) ?? ""; } catch { return ""; }
};
const saveValue = (key, value) => {
  try { localStorage.setItem(key, value); } catch {}
};

function readQueue() {
  try {
    const data = JSON.parse(savedValue(QUEUE) || "{}");
    return new Map(Object.entries(data).filter(([, pins]) => Array.isArray(pins)));
  } catch { return new Map(); }
}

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
    this.page = { ...EMPTY };
    this.lastAddress = savedValue(ADDRESS);
    this.queue = readQueue();
    this.targets = new Map();
    this.draft = null;
    this.hover = null;
    this.region = false;
    this.editingAddress = false;
    this.started = false;
    this.addressFocused = false;
    this.commandId = 0;
    this.pinId = 0;
    this.displayedAddress = this.lastAddress;
    this.addressInput = InputState.new({ value: this.lastAddress, placeholder: "http://localhost:5173" });
    this.addressInput.on("change", (_e, cx) => {
      this.editingAddress = this.addressInput.value() !== this.displayedAddress;
      cx.notify();
    });
    this.addressInput.on("submit", (_e, cx) => this.go(cx));
    this.addressInput.on("focus", (_e, cx) => { this.addressFocused = true; cx.notify(); });
    this.addressInput.on("blur", (_e, cx) => { this.addressFocused = false; cx.notify(); });
    this.noteInput = TextareaState.new({ placeholder: "What should the agent change?", rows: 2 });
    this.noteInput.on("submit", (e, cx) => { if (e.secondary) this.savePin(cx); });
    cx.timer.after(0, (cx) => this.start(cx));
  }

  start(cx) {
    if (this.watching) return;
    this.watching = true;
    cx.spawn(async (cx) => {
      try {
        for (;;) this.receive(await browserNextEvent(SESSION), cx);
      } catch (error) {
        this.watching = false;
        if (this.started) {
          this.page = { ...this.page, error: prettyError(error), loading: false };
          cx.notify();
        }
      }
    });
    if (this.readOpen(cx)) return;
    if (this.lastAddress) this.restore(cx);
    else this.addressInput.focus();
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
    if (open.url) this.go(cx, open.url, false, open.localStartup === true);
    else this.focusAddress();
    return true;
  }

  restore(cx) {
    this.started = true;
    const id = ++this.commandId;
    cx.spawn(async (cx) => {
      try {
        const state = await browserRequest(SESSION, "state");
        if (id !== this.commandId) return;
        this.applyPage(state);
        if (!state?.url || state.url === "about:blank") this.go(cx, this.lastAddress, false);
      } catch (error) {
        if (id === this.commandId) this.page = { ...this.page, error: prettyError(error), loading: false };
      }
      cx.notify();
    });
  }

  displayAddress(text) {
    this.displayedAddress = text;
    this.addressInput.set_value(text);
    this.editingAddress = false;
  }

  focusAddress() {
    this.addressInput.focus();
    this.addressInput.set_selected_range({ start: 0, end: this.addressInput.value().length });
  }

  focusPreview() {
    if (this.started && !this.page.error) browserFocus(SESSION);
    else this.handle.focus();
  }

  go(cx, raw = this.addressInput.value(), moveFocus = true, localStartup = false) {
    let url;
    try { url = addressFor(raw); }
    catch (error) {
      this.page = { ...this.page, error: prettyError(error) };
      cx.notify();
      return;
    }
    this.lastAddress = url;
    saveValue(ADDRESS, url);
    this.displayAddress(url);
    this.command("navigate", cx, localStartup ? { url, localStartup: true } : { url });
    // The first navigation mounts the surface. Focus it after that render
    // only for a person submitting the address, not for restore or CLI open.
    if (moveFocus) cx.timer.after(0, () => this.focusPreview());
  }

  applyPage(details) {
    if (!details || typeof details.url !== "string") return;
    if (details.url !== this.page.url || !details.inspecting) this.cancelRegion();
    this.page = { ...EMPTY, ...details };
    if (/^https?:\/\//i.test(details.url)) {
      this.lastAddress = details.url;
      saveValue(ADDRESS, details.url);
      if (!this.editingAddress) this.displayAddress(details.url);
    }
    if (!details.inspecting) this.hover = null;
  }

  receive(event, cx) {
    if (event?.event === "state") this.applyPage(event.data);
    else if (event?.event === "open") return this.readOpen(cx);
    else if (event?.event === "escape") return this.key({ key: "escape", modifiers: {} }, cx);
    else if (event?.event === "shortcut") {
      if (event.data?.key === "l") this.focusAddress();
      else if (event.data?.key === "r" && this.started) this.retry(cx);
      else return;
    } else if (event?.event === "region") return this.captureRegion(event.data?.rect, cx);
    else if (event?.event === "error") this.page = { ...this.page, error: prettyError(event.data?.error ?? event.data), loading: false };
    else if (event?.event === "selection") {
      const selection = event.data;
      if (selection?.kind === "clear") this.hover = null;
      else if (selection?.kind === "hover" && this.page.inspecting) {
        const label = cleanText(selection.element?.selector || selection.element?.tag, 120);
        if (label === this.hover) return;
        this.hover = label;
      } else if (selection?.kind === "pick" && this.page.inspecting && !this.draft && this.pins().length < MAX_PINS) {
        const pin = makePin(selection, this.page.url || this.lastAddress, this.nextPinId());
        if (!pin) return;
        this.editNote(pin, space(), false);
      } else return;
    } else return;
    cx.notify();
  }

  command(method, cx, params) {
    this.started = true;
    const id = ++this.commandId;
    if (["navigate", "back", "forward", "reload", "restart"].includes(method)) {
      this.page = { ...this.page, error: null, loading: true };
      this.hover = null;
      this.cancelRegion();
    }
    if (method === "inspect") {
      this.page.inspecting = params.enabled;
      if (!params.enabled) { this.hover = null; this.cancelRegion(); }
    }
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const next = await browserRequest(SESSION, method, params);
        if (id !== this.commandId) return;
        if (typeof next?.url === "string") this.applyPage(next);
        else if (method === "stop") this.page.loading = false;
        if (method === "restart" && (!next?.url || next.url === "about:blank") && this.lastAddress) this.go(cx, this.lastAddress, false);
      } catch (error) {
        if (id !== this.commandId) return;
        if (method === "inspect") this.page.inspecting = !params.enabled;
        this.page = { ...this.page, error: prettyError(error), loading: false };
      }
      cx.notify();
    });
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

  pins(id = space()) { return this.queue.get(id) ?? []; }

  nextPinId() { return Date.now().toString(36) + "-" + (++this.pinId); }

  cancelRegion() {
    this.capture = null;
    if (!this.region) return;
    this.region = false;
    browserRegion(SESSION, false);
  }

  toggleRegion(cx) {
    if (this.region) this.cancelRegion();
    else if (!this.draft && !this.capture && this.page.inspecting && !this.page.loading && this.pins().length < MAX_PINS) {
      this.captureError = null;
      this.region = true;
      browserRegion(SESSION, true);
      this.focusPreview();
    }
    cx.notify();
  }

  captureRegion(area, cx) {
    if (!this.region) return;
    this.cancelRegion();
    const rect = evidenceRect(area);
    if (!rect || this.draft || this.pins().length >= MAX_PINS) { cx.notify(); return; }
    const capture = this.capture = { space: space(), url: this.page.url, pin: this.nextPinId() };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const screenshot = await browserRequest(SESSION, "screenshot", { rect });
        if (capture !== this.capture || space() !== capture.space) return;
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
    this.reviewing = false;
    this.draft = { pin, space: id, editing };
    this.noteInput.set_value(pin.note);
    this.noteInput.focus();
  }

  editPin(id, cx) {
    const target = this.pins().find((pin) => pin.id === id);
    if (!target || this.draft || this.region || this.capture) return;
    this.editNote(target, space(), true);
    cx.notify();
  }

  writePins(id, pins) {
    if (pins.length) this.queue.set(id, pins);
    else this.queue.delete(id);
    saveValue(QUEUE, JSON.stringify(Object.fromEntries(this.queue)));
  }

  savePin(cx) {
    if (!this.draft) return;
    const { pin, space: id, editing } = this.draft, pins = this.pins(id);
    const note = cleanText(this.noteInput.value(), 900);
    if (editing) this.writePins(id, pins.map((item) => item.id === pin.id ? { ...pin, note } : item));
    else if (pins.length < MAX_PINS) this.writePins(id, [...pins, { ...pin, note }]);
    this.draft = null;
    this.focusPreview();
    cx.notify();
  }

  removePin(id, cx) {
    const current = space();
    this.writePins(current, this.pins(current).filter((pin) => pin.id !== id));
    if (this.onlyPinId() === id) this.onlyPin = null;
    cx.notify();
  }

  onlyPinId() { return this.onlyPin?.space === space() ? this.onlyPin.id : null; }

  selectPin(id, cx) {
    this.onlyPin = id ? { id, space: space() } : null;
    this.reviewing = false;
    cx.notify();
  }

  batch() {
    const id = this.onlyPinId(), pins = this.pins();
    return id ? pins.filter((pin) => pin.id === id) : pins;
  }

  copyDraft(cx) {
    const notes = this.batch();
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

  recipient() {
    const all = this.recipients();
    const picked = this.targets.get(space());
    if (picked) return all.find((item) => item.address === picked) ?? null;
    return all[0] ?? null;
  }

  nextRecipient(cx) {
    const all = this.recipients(), index = all.findIndex((a) => a.address === this.recipient()?.address);
    const next = all[index < 0 ? 0 : (index + 1) % all.length]?.address;
    if (next) this.targets.set(space(), next);
    cx.notify();
  }

  send(cx, address = this.recipient()?.address, pinIds = this.batch().map((pin) => pin.id)) {
    if (this.sending) return;
    const id = space(), queued = this.pins(id).filter((pin) => pinIds.includes(pin.id));
    const recipient = this.recipients().find((agent) => agent.address === address);
    if (!queued.length || !recipient) return;
    const sent = new Set(queued);
    this.sending = true;
    this.sendError = null;
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["send", recipient.address, noteMessage(queued)]);
        if (r.code !== 0) throw new Error(cleanText(r.stderr, 280) || "The agent didn't take the notes.");
        const left = this.pins(id).filter((note) => !sent.has(note));
        this.writePins(id, left);
        if (this.onlyPin?.space === id && !left.some((note) => note.id === this.onlyPin.id)) this.onlyPin = null;
        this.reviewing = false;
        notify({ title: "Browser notes sent to " + agentName(recipient), level: "success" });
      } catch (error) { this.sendError = prettyError(error); }
      this.sending = false;
      cx.notify();
    });
  }

  diagnose(kind, cx) {
    this.diagnostic = kind;
    this.logs = [];
    this.diagnosticError = null;
    cx.notify();
    const id = this.diagnosticId = (this.diagnosticId ?? 0) + 1;
    cx.spawn(async (cx) => {
      try {
        const data = await browserRequest(SESSION, kind);
        if (id !== this.diagnosticId) return;
        this.logs = Array.isArray(data) ? data.slice(-60).reverse() : [];
      } catch (error) {
        if (id === this.diagnosticId) this.diagnosticError = prettyError(error);
      }
      cx.notify();
    });
  }

  key(e, cx) {
    const cmd = window()?.platform === "macos" ? e.modifiers?.platform : e.modifiers?.control;
    const shortcut = cmd && !e.modifiers?.shift && !e.modifiers?.alt;
    if (shortcut && e.key === "l") this.focusAddress();
    else if (shortcut && e.key === "r" && this.started) this.retry(cx);
    else if (e.key === "escape") {
      if (this.draft) { this.draft = null; this.focusPreview(); }
      else if (this.region || this.capture) this.cancelRegion();
      else if (this.reviewing) this.reviewing = false;
      else if (this.addressFocused) { this.displayAddress(this.page.url || this.lastAddress); this.focusPreview(); }
      else if (this.page.inspecting) this.command("inspect", cx, { enabled: false });
      else if (this.diagnostic) this.diagnostic = null;
      else {
        const terminal = this.recipients()[0]?.address ?? focused()?.terminal;
        if (terminal) run("pane.focus", { terminal });
        else this.handle.focus();
      }
    } else return;
    cx.stop_propagation?.();
    cx.notify();
  }

  toolbar(t) {
    const button = (id, label, action, opts) => control(t, id, label, action, opts);
    return v_flex().gap(4).p(6).flex_none().bg(t.surface)
      .child(h_flex().gap(5).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().text_size(13).child(this.page.title || "Browser"))
        .when(Boolean(this.page.loading), row => row.child(div().text_size(10.5).text_color(t.dim).child("Loading…")))
        .child(button("browser-inspect", "Design mode", (cx) => this.command("inspect", cx, { enabled: !this.page.inspecting }), { active: this.page.inspecting, disabled: !this.page.url || this.page.loading }))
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
    const count = this.pins().length;
    const instruction = this.region ? "Drag a rectangle over the page." : this.capture ? "Capturing region…"
      : this.captureError || (count >= MAX_PINS ? "Queue full. Send or remove a note to continue."
        : this.draft ? "Finish the note below." : this.hover || "Point at an element and click to add a note.");
    return h_flex().gap(8).px(10).py(5).items_center().flex_none().bg(t.raised).border_t_1().border_color(t.border)
      .text_size(11).child(div().font_semibold().text_color(t.accent).child("DESIGN"))
      .child(div().flex_1().min_w(0).truncate().text_color(t.muted).child(instruction))
      .child(control(t, "browser-region", this.region ? "Cancel region" : "Region", (cx) => this.toggleRegion(cx), {
        active: this.region, disabled: Boolean(this.draft || this.capture || this.page.loading || count >= MAX_PINS),
      }));
  }

  notes(t) {
    const pins = this.pins(), batch = this.batch(), target = this.recipient(), chosen = this.onlyPinId();
    const label = this.sending ? "Sending…" : target
      ? (chosen ? "Send note to " : "Send to ") + cleanText(agentName(target), 22) : "Send notes";
    return v_flex().flex_none().gap(5).p(7).bg(t.surface).border_t_1().border_color(t.border)
      .when(this.draft?.space === space(), (el) => el
        .child(div().truncate().text_size(12).font_semibold().child(pinLabel(this.draft.pin)))
        .child(Textarea.new(this.noteInput).w_full().h(49).rounded(6).bg(t.background).text_color(t.foreground).text_size(12))
        .child(h_flex().gap(4).justify_end().child(control(t, "browser-note-cancel", "Cancel", (cx) => { this.draft = null; this.focusPreview(); cx.notify(); }))
          .child(control(t, "browser-note-add", this.draft.editing ? "Save note" : "Queue note", (cx) => this.savePin(cx), { active: true }))))
      .when(pins.length > 0, (el) => el
        .child(v_flex().id("browser-pin-list").max_h(108).min_h(0).overflow_y_scrollbar().gap(1)
          .children(pins.map((pin, i) => h_flex().id(pin.id).items_center().gap(5).h(27).text_size(11).rounded(5)
            .when(chosen === pin.id, (row) => row.bg(t.raised))
            .child(div().size(17).rounded(4).bg(t.accent).text_color(t.accent_foreground).text_center().child(String(i + 1)))
            .child(div().id("browser-select-" + pin.id).role("button").accessibility_label("Select note " + (i + 1)).flex_1().min_w(0).truncate()
              .cursor_pointer().on_click((_event, cx) => this.selectPin(chosen === pin.id ? null : pin.id, cx)).child(pin.note || pinLabel(pin)))
            .when(Boolean(pin.screenshot), (el) => el.child(div().text_color(t.dim).child("PNG")))
            .child(control(t, "browser-edit-" + pin.id, "Edit note " + (i + 1), (cx) => this.editPin(pin.id, cx), { icon: "pencil-square", disabled: Boolean(this.draft) }))
            .child(control(t, "browser-remove-" + pin.id, "Remove note " + (i + 1), (cx) => this.removePin(pin.id, cx), { icon: "x-mark" })))))
        .child(h_flex().items_center().gap(5)
          .child(div().flex_1().min_w(0).truncate().text_size(11).text_color(t.dim).child(this.sendError || (target ? (target.tab_name ?? "") : "Start a local agent in this space to send notes.")))
          .when(Boolean(chosen), row => row.child(control(t, "browser-note-all", "All notes", (cx) => this.selectPin(null, cx))))
          .when(this.recipients().length > (target ? 1 : 0), row => row.child(control(t, "browser-recipient", target ? "Next agent" : "Choose agent", (cx) => this.nextRecipient(cx))))
          .child(control(t, "browser-review", "Review draft", (cx) => { this.reviewing = !this.reviewing; cx.notify(); }, { active: this.reviewing, disabled: !batch.length }))
          .child(control(t, "browser-send", label,
            (cx) => this.send(cx, target?.address, batch.map((pin) => pin.id)), { active: Boolean(target) && !this.sending, disabled: !target || this.sending || !batch.length }))))
      .when(Boolean(this.reviewing && batch.length), (el) => el.child(this.review(t, batch)));
  }

  review(t, batch) {
    return v_flex().gap(5).p(7).rounded(7).bg(t.raised)
      .child(h_flex().gap(5).items_center().child(div().flex_1().truncate().text_size(11).text_color(t.muted).child("Nothing has been sent. Copy this to paste it yourself."))
        .child(control(t, "browser-copy-draft", "Copy draft", (cx) => this.copyDraft(cx))))
      .child(v_flex().id("browser-draft-scroll").max_h(92).min_h(0).overflow_y_scrollbar()
        .children(noteMessage(batch).split("\n").map((line) => div().text_size(11).text_color(t.foreground).child(line || " "))));
  }

  diagnostics(t) {
    const kind = this.diagnostic;
    return v_flex().bg(t.surface).border_t_1().border_color(t.border).flex_none().gap(4).p(6)
      .child(h_flex().gap(4)
        .child(control(t, "browser-console", "Console", (cx) => this.diagnose("console", cx), { active: kind === "console", disabled: !this.started }))
        .child(control(t, "browser-network", "Network", (cx) => this.diagnose("network", cx), { active: kind === "network", disabled: !this.started }))
        .child(div().flex_1())
        .child(control(t, "browser-restart", "Restart preview", (cx) => this.command("restart", cx), { disabled: !this.started })))
      .when(Boolean(kind), (el) => el
        .child(h_flex().px(3).items_center().gap(6)
          .child(div().flex_1().min_w(0).truncate().text_color(t.dim).text_size(11).child(this.diagnosticError || (this.logs.length ? "Most recent first" : "No entries")))
          .child(control(t, "browser-refresh-logs", "Refresh", (cx) => this.diagnose(kind, cx)))
          .child(control(t, "browser-close-logs", "Close diagnostics", (cx) => { this.diagnostic = null; cx.notify(); }, { icon: "x-mark" })))
        .child(v_flex().id("browser-diagnostics-list").min_h(0).max_h(112).overflow_y_scrollbar()
          .children(this.logs.map((entry, index) => div().id("browser-log-" + index).truncate().px(3).py(2).text_size(10.5).font_family("monospace").text_color(t.muted)
            .child(kind === "console" ? cleanText(entry.level + "  " + entry.text, 220)
              : cleanText([entry.status || entry.error, entry.method, entry.url].filter(Boolean).join("  "), 220))))));
  }

  render() {
    const t = theme(), hasNotes = this.pins().length || this.draft?.space === space();
    const hint = this.page.error ? errorHint(this.page.error) : "";
    return v_flex().id("browser-panel").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).min_w(0).overflow_hidden().rounded(10).bg(t.background).text_color(t.foreground)
      .child(this.toolbar(t))
      .when(this.page.inspecting, el => el.child(this.designStrip(t)))
      .child(v_flex().id("browser-viewport").flex_1().min_h(0).min_w(0).overflow_hidden()
        .child(this.page.error
          ? v_flex().gap(8).p(14).child(div().text_size(14).font_semibold().child("Couldn't open this page"))
            .when(Boolean(hint), el => el.child(div().text_size(12).text_color(t.foreground).child(hint)))
            .child(div().text_size(12).text_color(t.muted).child(this.page.error))
            .child(h_flex().child(control(t, "browser-retry", "Try again", (cx) => this.retry(cx))))
          : this.started ? BrowserSurface.new(SESSION).size_full()
            : v_flex().gap(6).p(16).child(div().font_semibold().text_size(14).child("Open a development preview"))
              .child(div().text_size(12).text_color(t.dim).child("Start your server, then enter its address above."))))
      .when(Boolean(hasNotes), el => el.child(this.notes(t)))
      .child(this.diagnostics(t));
  }
}
