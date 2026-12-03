// App-owned settings: a full page over the window, its six pages listed on the left and the shown
// one on a card. Writes changes immediately; no Save step. Esc or Back closes it.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { hc, run, theme, themes, fonts, updates, telemetry, settings, layouts, shared, setShared, appHome, readTextFile, writeTextFile, playSound, props, closeOverlay, window } from "herdr";
import { look, kx, MONO } from "./look.js";
import { button, card, doing, note, pageTitle, result, row, section, segmented, stepper, toggle } from "./parts.js";
import SessionRecovery from "./recovery.js";

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;

const SECTIONS = [
  { id: "look", title: "Look", icon: kx("look") },
  { id: "machines", title: "Machines", icon: I("heroicons/server-stack") },
  { id: "recovery", title: "Recovery", icon: kx("refresh") },
  { id: "alerts", title: "Alerts", icon: I("heroicons/bell") },
  { id: "updates", title: "Updates", icon: I("heroicons/arrow-down-tray") },
  { id: "privacy", title: "Privacy", icon: kx("shield") },
];

const LOOKS = { main: "Kavex", terminals: "Terminals" };
const APPEARANCES = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
];

// The panels a person can turn off, the same list the welcome offers ("workspace.panels").
const PANELS = [
  ["files", "Files panel", "Browse this space's files beside your terminals."],
  ["changes", "Changes panel", "Review your work beside your terminals."],
];

// The design's four accents. The first is the kavex themes' own (#6a55e6 in kavex-light), so
// picking it takes the person's colors away rather than writing violet over the light theme's.
const ACCENTS = [["#8f7bff", "Violet"], ["#b18cff", "Lilac"], ["#6f8cff", "Blue"], ["#5ee6ff", "Cyan"]];
// The theme colors that follow the accent in settings.json "colors": these take it as it is...
const ACCENT_SOLID = ["accent", "accent_text", "row_ring", "chip_active_ring", "inspect_hover_outline", "inspect_selected_outline", "inspect_label_bg"];
// ...and these as a 16% wash, as the kavex theme has them.
const ACCENT_WASH = ["accent_text_soft", "inspect_fill"];

// What the app uses when settings.json names no font (settings.rs).
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_UI_FONT = "Figtree";

export default class Settings extends View {
  init(_props, cx) {
    const asked = props()?.section;
    this.section = SECTIONS.some((s) => s.id === asked) ? asked : "look";
    this.picking = null; // "font" | "ui_font" while its list is open
    this.filter = "";
    this.fontInput = InputState.new({ placeholder: "Type to search fonts" });
    this.fontInput.on("change", (_e, cx) => { this.filter = this.fontInput.value(); cx.notify(); });
    this.fontInput.on("focus", (_e, cx) => { this.fontFocused = true; cx.notify(); });
    this.fontInput.on("blur", (_e, cx) => { this.fontFocused = false; cx.notify(); });
    this.renameInput = InputState.new();
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.on("change", (_e, cx) => { if (this.machineEdit?.action === "rename") this.machineEdit.name = this.renameInput.value(); cx.notify(); });
    this.renameInput.on("submit", (_e, cx) => {
      const edit = this.machineEdit;
      if (edit?.action === "rename") this.machineAction(edit.machine, "rename", cx, edit.name);
    });
    this.person = {};
    this.raw = null;
    this.previews = {}; // layout name -> its "preview" picture
    this.previewsOf = "";
    this.showData = false;
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    this.recoveryPage = null;
    if (this.section === "recovery") this.openRecovery(cx);
    cx.spawn(async (cx) => {
      await this.load();
      if (this.section === "machines") await this.loadMachines();
      cx.notify();
    });
    // After "Check now": follow the look (the answer comes from the app), then
    // "Up to date" for a moment.
    cx.timer.every(300, (cx) => {
      if (!this.asked) return;
      if (updates().checking) this.asked = Date.now();
      else if (Date.now() - this.asked >= 3000) this.asked = null;
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (this.section !== "machines") return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
  }

  file() {
    return `${appHome()}/settings.json`;
  }

  // Each layout file may name a picture of itself (`"preview"` on its root).
  loadPreviews(names, cx) {
    this.previewsOf = names.join("\n");
    cx.spawn(async (cx) => {
      const found = {};
      for (const name of names) {
        try {
          const preview = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}").preview;
          if (typeof preview === "string" && preview) found[name] = preview;
        } catch {}
      }
      this.previews = found;
      cx.notify();
    });
  }

  async load() {
    this.raw = await readTextFile(this.file());
    try {
      this.person = this.raw ? JSON.parse(this.raw) : {};
    } catch {
      this.person = {};
    }
  }

  // Changes settings.json the way an agent would: read, change, write back
  // only if nobody changed it meanwhile (else read again and redo).
  change(edit, cx) {
    cx.spawn(async (cx) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await this.load();
        const next = JSON.parse(JSON.stringify(this.person));
        edit(next);
        try {
          await writeTextFile(this.file(), JSON.stringify(next, null, 2) + "\n", this.raw);
          this.person = next;
          break;
        } catch {}
      }
      cx.notify();
    });
  }

  dismiss() {
    closeOverlay(props().overlay);
  }

  openRecovery(cx) {
    if (this.recoveryPage) this.recoveryPage.refresh(cx);
    else {
      this.recoveryPage = new SessionRecovery();
      this.recoveryPage.init({}, cx);
    }
  }

  show(id, cx) {
    this.section = id;
    this.picking = null;
    this.machineEdit = null;
    this.handle.focus();
    if (id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
    if (id === "recovery") this.openRecovery(cx);
    cx.notify();
  }

  // A layout or theme to pick: the pill fill and an accent check when it's the one in use.
  // Layouts get the wide card, themes the narrow one.
  choice(t, id, on, wide, picture, label, onClick) {
    return v_flex().id(id).w(wide ? 172 : 121).flex_none().gap(wide ? 10 : 8).pt(wide ? 10 : 6).px(wide ? 10 : 6).pb(wide ? 11 : 8).rounded(14)
      .bg(on ? t.pill : t.card)
      .cursor_pointer()
      .when(!on, (el) => el.hover((s) => s.bg(t.pill)))
      .on_click(onClick)
      .child(picture)
      .child(h_flex().px(4).gap(6).items_center()
        .child(div().flex_1().min_w(0).truncate().text_size(wide ? 13 : 12).text_color(t.foreground).child(label))
        .when(on, (el) => el.child(svg(kx("check")).size(16).flex_none().text_color(t.accent))));
  }

  // Look -----------------------------------------------------------------

  // A layout drawn in blocks: the sidebar and the work for Kavex, two terminals for Terminals,
  // one block for a layout of the person's own. A layout's own picture wins.
  layoutPicture(t, name) {
    if (this.previews[name]) return div().w_full().h(72).child(image(this.previews[name]).size_full().rounded(9));
    const block = (el, opacity) => el.rounded(5).bg(t.text_faint).opacity(opacity);
    const blocks = name === "main" ? [block(div().flex_basis(0).flex_grow(28), 0.6), block(div().flex_basis(0).flex_grow(72), 0.3)]
      : name === "terminals" ? [block(div().flex_1(), 0.3), block(div().flex_1(), 0.3)]
      : [block(div().flex_1(), 0.3)];
    return div().flex().flex_row().w_full().h(72).p(6).gap(4).rounded(9).bg(t.canvas).children(blocks);
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "main";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    const names = [...layouts()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (names.join("\n") !== this.previewsOf) this.loadPreviews(names, cx);
    return h_flex().w_full().flex_wrap().gap(8).children(names.map((name) =>
      this.choice(t, `st-l-${name}`, name === current, true, this.layoutPicture(t, name), LOOKS[name] ?? name, (_e, cx) => {
        run("layout.switch", { name });
        cx.notify();
      })));
  }

  appearancePicker(t) {
    const pick = (value, _e, cx) =>
      this.change((p) => {
        if (value === "system") delete p.appearance;
        else p.appearance = value;
      }, cx);
    return segmented(t, "st-ap", APPEARANCES, this.person.appearance ?? "system", pick);
  }

  // The toolbar's Files and Changes buttons follow this. The tabs mod closes disabled views.
  panels() {
    return shared("workspace.panels") ?? PANELS.map(([id]) => id);
  }

  togglePanel(id) {
    const shown = this.panels(), on = shown.includes(id);
    setShared("workspace.panels", PANELS.map(([p]) => p).filter((p) => (p === id ? !on : shown.includes(p))));
  }

  usageOn() {
    return shared("usage.enabled") !== false;
  }

  // Off leaves nothing behind, so turning it back on asks OpenCode's question again. Clearing "usage"
  // also takes the mark a check running now would need to save (`checkUsage`).
  toggleUsage() {
    const on = this.usageOn();
    setShared("usage.enabled", !on);
    if (on) {
      setShared("usage", null);
      setShared("usage.opencode", null);
      setShared("usage.consent", null);
      setShared("usage.warned", null);
      setShared("usage.history", null);
    }
  }

  // The accent the person picked, or the themes' own.
  accent() {
    return (this.person.colors?.accent ?? ACCENTS[0][0]).toLowerCase();
  }

  // Writes the accent and every color drawn from it into settings.json "colors", which go over
  // the theme in light and dark alike; the themes' own accent takes them away again.
  setAccent(hex, cx) {
    this.change((p) => {
      const colors = { ...(p.colors ?? {}) };
      for (const key of [...ACCENT_SOLID, ...ACCENT_WASH]) delete colors[key];
      if (hex !== ACCENTS[0][0]) {
        for (const key of ACCENT_SOLID) colors[key] = hex;
        for (const key of ACCENT_WASH) colors[key] = `${hex}29`;
      }
      if (Object.keys(colors).length) p.colors = colors;
      else delete p.colors;
    }, cx);
  }

  // 22 px swatches; the picked one has a 2 px ring with a 2 px gap of the card around it.
  accentPicker() {
    const now = this.accent();
    return h_flex().gap(2).items_center().children(ACCENTS.map(([hex, name]) => {
      const on = hex === now;
      return h_flex().id(`st-accent-${name.toLowerCase()}`).size(30).flex_none().items_center().justify_center().rounded(15)
        .tooltip(name)
        .accessibility_label(`${name} accent`)
        .when(on, (el) => el.border_2().border_color(hex))
        .when(!on, (el) => el.cursor_pointer().hover((s) => s.opacity(0.85)).on_click((_e, cx) => this.setAccent(hex, cx)))
        .child(div().size(22).flex_none().rounded(11).bg(hex));
    }));
  }

  // A theme in small: its background, a line of its text, and four of its colors.
  themePicture(t, c) {
    const dot = (color) => div().size(7).flex_none().rounded(4).bg(color);
    return v_flex().w_full().h(54).px(12).gap(8).justify_center().rounded(9).bg(c.background).border_1().border_color(t.card_border)
      .child(div().w(40).h(4).rounded(2).bg(c.terminal_foreground ?? c.foreground))
      .child(h_flex().gap(4).children([c.ansi4, c.ansi5, c.ansi2, c.ansi3].map(dot)));
  }

  themePicker(t, light) {
    const s = settings();
    const current = light ? s.theme_light : s.theme_dark;
    return h_flex().w_full().flex_wrap().gap(8).children(
      // A theme named like a layout is that layout's own.
      themes()
        .filter((x) => Boolean(x.light) === light && (x.name === shared("layout") || !layouts().includes(x.name)))
        .map(({ name, colors }) => this.choice(t, `st-t-${name}`, name === current, false, this.themePicture(t, colors), name.replace(/-/g, " "), (_e, cx) => {
          run("app.theme", { name });
          cx.notify();
        })),
    );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family, width) {
    const open = this.picking === which;
    return h_flex().id(`st-f-${which}`).w(width).h(30).pl(12).pr(10).gap(8).items_center().rounded(10).bg(t.well)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.picking = open ? null : which;
        this.filter = "";
        this.fontInput.set_value("");
        if (this.picking) this.fontInput.focus();
        else this.handle.focus();
        cx.notify();
      })
      .child(div().flex_1().min_w(0).truncate().font_family(family).text_size(13).text_color(t.foreground).child(family))
      .child(svg(I("chevron-down")).size(12).flex_none().text_color(t.muted));
  }

  // Search, then the default and up to 200 fonts, each in itself; the person's pick has the check.
  fontList(t, which, def) {
    const q = this.filter.toLowerCase();
    const matches = fonts().filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
    const mine = this.person[which] ?? null;
    const choose = (name, cx) => {
      this.change((p) => {
        if (name === null) delete p[which];
        else p[which] = name;
      }, cx);
      this.picking = null;
      this.handle.focus();
      cx.notify();
    };
    const item = (id, label, family, on, onClick) =>
      h_flex().id(id).h(30).px(10).gap(8).flex_none().items_center().rounded(8).cursor_pointer()
        .when(on, (el) => el.bg(t.pill))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(onClick)
        .child(div().flex_1().min_w(0).truncate().font_family(family).text_size(13).text_color(t.foreground).child(label))
        .when(on, (el) => el.child(svg(kx("check")).size(16).flex_none().text_color(t.accent)));
    return v_flex().mx(12).mb(10).p(6).gap(1).rounded(12).bg(t.well)
      // Let the child's native scroll run before stopping the page's wheel event.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(div().pt(2).px(2).pb(6).child(h_flex().h(30).px(10).items_center().rounded(10).border_1().border_color(this.fontFocused ? t.accent : t.border)
        .text_size(13).child(Input.new(this.fontInput).flex_1().h(28).text_color(t.foreground))))
      .child(div().id(`st-fl-${which}`).h(200).overflow_y_scrollbar()
        .child(v_flex().w_full().gap(1)
          .when(!q, (el) => el.child(item(`st-fd-${which}`, `Default (${def})`, def, mine === null, (_e, cx) => choose(null, cx))))
          .children(matches.map((f, i) => item(`st-fi-${which}-${i}`, f, f, mine === f, (_e, cx) => choose(f, cx))))));
  }

  // A font's row, its list under it while open. When the layout sets its own font, says so.
  fontRow(t, which, title, family, def, sizeKey, sizeNow) {
    const own = (this.person[which] ?? def) !== family;
    const size = (d, cx) => this.change((q) => (q[sizeKey] = Math.max(8, Math.min(32, (q[sizeKey] ?? sizeNow) + d))), cx);
    return v_flex().w_full()
      .child(row(t, title, own ? "This layout sets its own; yours shows in the others." : null, h_flex().gap(8).items_center()
        .child(this.fontButton(t, which, family, sizeKey ? 200 : 300))
        // The panels' text follows zoom: they size their rows to it.
        .when(Boolean(sizeKey), (el) => el.child(stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`, (_e, cx) => size(-1, cx), (_e, cx) => size(1, cx), 30)))))
      .when(this.picking === which, (el) => el.child(this.fontList(t, which, def)));
  }

  look(t, cx) {
    const s = settings();
    const main = shared("layout") === "main";
    return v_flex().w_full().gap(28)
      .child(section(t, "Layout", this.layoutPicker(t, cx)))
      .when(main, (el) => el.child(section(t, "Workspace", card(t,
        ...PANELS.map(([id, title, about]) => row(t, title, about, toggle(t, `st-panel-${id}`, this.panels().includes(id), () => this.togglePanel(id)))),
        row(t, "Usage limits", "Show account usage in the footer and refresh while Kavex is active.", toggle(t, "st-usage", this.usageOn(), () => this.toggleUsage()))))))
      .child(section(t, "Theme",
        card(t, row(t, "Appearance", "Light or dark, or as your system is now.", this.appearancePicker(t))),
        note(t, "Each layout keeps its own light and dark theme.")))
      .child(section(t, "Accent", card(t, row(t, "Accent colour", "Focus rings, toggles, selected marks and links.", this.accentPicker()))))
      .child(section(t, "Dark", this.themePicker(t, false)))
      .child(section(t, "Light", this.themePicker(t, true)))
      .child(section(t, "Size and fonts", card(t,
        row(t, "Zoom", "Everything: terminals, panels, text.", h_flex().gap(8).items_center()
          .child(stepper(t, "st-zoom", `${Math.round(s.zoom * 100)}%`, () => run("app.zoom_out"), () => run("app.zoom_in")))
          .child(button(t, "st-zoom-reset", "Reset", "secondary", { onClick: () => run("app.zoom_reset") }))),
        this.fontRow(t, "font", "Terminal font", s.font_family, DEFAULT_FONT, "font_size", s.font_size),
        this.fontRow(t, "ui_font", "Interface font", s.ui_font_family, DEFAULT_UI_FONT))));
  }

  // Machines -------------------------------------------------------------

  async loadMachines() {
    if (this.machineLoading) return;
    this.machineLoading = true;
    try {
      const r = await hc(["machine", "ls", "--json"]);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "Couldn't read machines.");
      const list = JSON.parse(r.stdout).machines;
      if (!Array.isArray(list)) throw new Error("Couldn't read machines.");
      this.machineList = list.filter((m) => !m.temporary);
      this.machineError = null;
    } catch (e) {
      this.machineError = String(e);
    } finally {
      this.machineLoading = false;
    }
  }

  machineAction(machine, action, cx, name) {
    if (this.machineBusy[machine]) return;
    if (action === "rename" && (!name?.trim() || name.trim() === machine)) return;
    this.machineBusy[machine] = action;
    delete this.machineResults[machine];
    this.machineEdit = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["machine", action, machine];
        if (action === "rename") args.push(name.trim());
        const r = await hc(args);
        let payload = null;
        try { payload = JSON.parse(r.stdout || r.stderr); } catch {}
        if (r.code !== 0) throw new Error(payload?.error?.message || (r.stderr || r.stdout || "It didn't work.").trim());
        const message = action === "update"
          ? `Updated ${machine}${payload?.version ? ` to hc ${payload.version}` : ""}; its terminals kept running.`
          : action === "rename" ? `Renamed ${machine} to ${name.trim()}.` : `Removed ${machine}; its terminals keep running there.`;
        if (action === "update") this.machineResults[machine] = { message, ok: true };
        else this.machineNotice = message;
      } catch (e) {
        this.machineResults[machine] = { message: String(e), ok: false };
      } finally {
        delete this.machineBusy[machine];
      }
      await this.loadMachines();
      cx.notify();
    });
  }

  olderCore(remote, local) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v ?? "");
    const a = parse(remote), b = parse(local);
    if (!a || !b) return false;
    for (let i = 1; i <= 3; i++) {
      if (+a[i] !== +b[i]) return +a[i] < +b[i];
    }
    if (!a[4] || !b[4]) return Boolean(a[4] && !b[4]);
    const x = a[4].split("."), y = b[4].split(".");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (x[i] === undefined || y[i] === undefined) return x[i] === undefined;
      const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
      return xn && yn ? +x[i] < +y[i] : xn !== yn ? xn : x[i] < y[i];
    }
    return false;
  }

  machineLine(t, color, name, facts) {
    return h_flex().flex_1().min_w(0).gap(12).items_center()
      .child(div().size(8).flex_none().rounded(4).bg(color))
      .child(v_flex().flex_1().min_w(0).gap(3)
        .child(div().text_size(13.5).text_color(t.foreground).child(name))
        .child(div().truncate().font_family(MONO).text_size(11).text_color(t.muted).child(facts)));
  }

  startEdit(machine, action, cx) {
    this.machineEdit = { machine, action, name: machine };
    if (action === "rename") {
      this.renameInput.set_value(machine);
      this.renameInput.set_selected_range({ start: 0, end: encodeURIComponent(machine).replace(/%[0-9A-F]{2}/g, "_").length });
      this.renameFocused = true;
      this.renameInput.focus();
    }
    cx.notify();
  }

  cancelEdit(t, machine) {
    return button(t, `st-m-cancel-${machine}`, "Cancel", "ghost", { small: true, onClick: (_e, cx) => { this.machineEdit = null; this.handle.focus(); cx.notify(); } });
  }

  // Under its row, in from the dot: the new name, or the question before removing.
  editBox(t, m, edit) {
    const box = (el) => el.ml(32).mr(12).mb(12).rounded(12).bg(t.well);
    if (edit.action === "rm") return box(h_flex()).pl(12).pr(10).py(10).gap(8).items_center()
      .child(div().flex_1().min_w(0).text_size(13).text_color(t.text_secondary).child(`Remove ${m.name}? Its terminals keep running there.`))
      .child(this.cancelEdit(t, m.name))
      .child(button(t, `st-m-confirm-${m.name}`, "Remove machine", "danger", { small: true, onClick: (_e, cx) => this.machineAction(m.name, "rm", cx) }));
    return box(v_flex()).p(12).gap(8)
      .child(div().text_size(12).text_color(t.text_secondary).child("New name (addresses using the old name stop working)"))
      .child(h_flex().gap(8).items_center()
        .child(Input.new(this.renameInput).flex_1().min_w(0).h(30).px(12).rounded(10).border_1().border_color(this.renameFocused ? t.accent : t.border).bg(t.well).text_size(13).text_color(t.foreground))
        .child(this.cancelEdit(t, m.name))
        .child(button(t, `st-m-save-${m.name}`, "Save", "primary", { small: true, onClick: (_e, cx) => this.machineAction(m.name, "rename", cx, edit.name) })));
  }

  machineRow(t, m, localVersion) {
    const busy = this.machineBusy[m.name];
    const edit = this.machineEdit?.machine === m.name ? this.machineEdit : null;
    const state = String(m.state ?? "unknown").replace(/[_-]/g, " ");
    const color = ["connected", "online"].includes(m.state) ? t.done : ["connecting", "reconnecting"].includes(m.state) ? t.working : t.failed;
    const failed = this.machineResults[m.name]?.ok === false ? this.machineResults[m.name].message : null;
    const controls = busy
      ? doing(t, busy === "update" ? "Updating…" : busy === "rename" ? "Renaming…" : "Removing…")
      : h_flex().flex_none().gap(8).items_center()
        .when(this.olderCore(m.version, localVersion), (el) => el.child(button(t, `st-m-update-${m.name}`, "Update", "primary", { small: true, onClick: (_e, cx) => this.machineAction(m.name, "update", cx) })))
        .children([["rename", "Rename"], ["rm", "Remove"]].map(([action, label]) =>
          button(t, `st-m-${action}-${m.name}`, label, "secondary", { small: true, onClick: (_e, cx) => this.startEdit(m.name, action, cx) })));
    const under = (text, color) => div().ml(32).mr(12).mb(12).text_size(12.5).text_color(color).child(text);
    return v_flex().w_full()
      .child(h_flex().w_full().px(12).py(11).gap(12).items_center()
        .child(this.machineLine(t, color, m.name, `${m.target ?? ""} · ${state} · ${m.version ? `hc ${m.version}` : "hc version unknown"}`))
        .child(controls))
      .when(busy === "update", (el) => el.child(under("Copying this computer's herdr-core. Its terminals keep running.", t.muted)))
      .when(Boolean(edit) && !busy, (el) => el.child(this.editBox(t, m, edit)))
      .when(Boolean(failed), (el) => el.child(under(failed, t.failed)));
  }

  machines(t) {
    const version = updates().core.version;
    const list = this.machineList ?? [];
    // A machine's failure stays under its row; what went well is said under the list.
    const lines = [
      ...list.map((m) => this.machineResults[m.name]).filter((r) => r?.ok).map((r) => result(t, true, r.message)),
      this.machineNotice ? result(t, true, this.machineNotice) : null,
      this.machineError ? result(t, false, this.machineError) : null,
    ].filter(Boolean);
    return v_flex().w_full().gap(28)
      .child(card(t, h_flex().w_full().px(12).py(11).child(this.machineLine(t, t.done, "This computer", `connected · ${version ? `hc ${version}` : "hc version unknown"}`))))
      .child(note(t, "Your computers, reached over ssh. Their terminals keep running when you disconnect."))
      .when(this.machineList === null && !this.machineError, (el) => el.child(doing(t, "Reading machines…").px(4)))
      .when(list.length > 0, (el) => el.child(card(t, ...list.map((m) => this.machineRow(t, m, version)))))
      .when(this.machineList?.length === 0, (el) => el.child(note(t, "No other machines yet.")))
      .when(lines.length > 0, (el) => el.child(v_flex().w_full().gap(8).children(lines)))
      .child(h_flex().child(button(t, "st-m-add", "Add a machine", "primary", { icon: kx("plus"), onClick: () => run("mod.open", { name: "machine-add" }) })));
  }

  // Alerts ---------------------------------------------------------------

  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "Kavex's sound");
    const play = (id, which) => button(t, id, "Play", "secondary", { icon: kx("play"), onClick: () => playSound(which) });
    return section(t, "Sounds",
      card(t,
        row(t, "Play sounds", "When an agent needs you, and when one finishes while you're not looking. A note shows in the corner either way.",
          toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx))),
        row(t, "An agent needs you", file(sounds.blocked), play("st-play-blocked", "blocked")),
        row(t, "An agent finished", file(sounds.done), play("st-play-done", "done"))),
      note(t, "Want your own sounds? Ask your agent to set sounds.done and sounds.blocked in settings.json to an MP3."));
  }

  // Updates --------------------------------------------------------------

  named(t, name, version) {
    return h_flex().gap(8).items_center().text_size(13.5).text_color(t.foreground)
      .child(name)
      .child(div().font_family(MONO).text_size(11).text_color(t.muted).child(version ?? ""));
  }

  updates(t) {
    const u = updates();
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const checked = u.checked ? ` Checked at ${at(u.checked)}.` : "";
    // Pressed: "Checking…" while it looks, then "Up to date" for a moment
    // (a find changes the row instead). One per row: an element shows once.
    const asked = this.asked && Date.now() - this.asked < 3000;
    const check = (id) =>
      !u.checks
        ? null
        : u.checking && this.asked
          ? button(t, id, "Checking…", "secondary", { busy: true })
          : asked
            ? button(t, id, "✓ Up to date", "secondary", { disabled: true })
            : button(t, id, "Check now", "secondary", { onClick: (_e, cx) => {
                this.asked = Date.now();
                run("app.check_updates");
                cx.notify();
              } });
    const app = !u.app.updates
      ? ["A build from source: it updates with git, not here.", null]
      : u.app.ready
        ? [`${u.app.ready} is ready. Restart to switch now; it also switches when you quit.`, button(t, "st-app-update", "Restart to update", "primary", { onClick: () => run("app.update") })]
        : [`Up to date.${checked}`, check("st-check-app")];
    const c = u.core;
    const failed = (text) => div().text_size(12.5).line_height("18px").text_color(t.failed).child(text);
    const core = c.managed
      ? [`Managed by ${c.managed}: update it there.`, null]
      : c.updating
        ? ["Updating… your terminals keep running.", doing(t, "Updating…")]
        : c.error
          ? [failed(`The update failed: ${c.error}`), button(t, "st-core-retry", "Try again", "secondary", { onClick: () => run("app.update_core") })]
          : c.ready
            ? [`${c.ready} is ready. Your terminals keep running through it.`, button(t, "st-core-update", "Update herdr-core", "primary", { onClick: () => run("app.update_core") })]
            : u.checks
              ? [`Up to date.${checked}`, check("st-check-core")]
              : ["Not checked: a build from source looks for no updates.", null];
    return v_flex().w_full().gap(28)
      .child(section(t, "Kavex", card(t, row(t, this.named(t, "Kavex", u.app.version), app[0], h_flex().gap(8).items_center()
        .child(button(t, "st-whats-new", "What's new", "secondary", { onClick: () => { closeOverlay(props()?.overlay); run("app.whats_new"); } }))
        .when(Boolean(app[1]), (el) => el.child(app[1]))))))
      .child(section(t, "herdr-core",
        card(t, row(t, this.named(t, "herdr-core", c.version), core[0], core[1])),
        note(t, "Kavex looks for both every hour and tells you in the corner. herdr-core runs your terminals, so they keep running through its updates.")));
  }

  // Privacy --------------------------------------------------------------

  // A report as it goes out, one line per line of JSON.
  report(t, id, title, about, report) {
    const lines = JSON.stringify(report, null, 2).split("\n");
    return v_flex().id(id).w_full().p(12).gap(6).rounded(12).overflow_hidden().bg(t.well)
      .child(div().text_size(13).font_medium().text_color(t.foreground).child(title))
      .when(Boolean(about), (el) => el.child(div().text_size(12).text_color(t.muted).child(about)))
      .child(v_flex().w_full().children(lines.map((l) =>
        div().font_family(MONO).text_size(11.5).line_height("18px").text_color(t.terminal_foreground ?? t.text_secondary).whitespace_nowrap().child(l || " "))));
  }

  privacy(t) {
    const s = telemetry();
    const on = s ? s.setting : this.person.telemetry !== false;
    const at = (secs) => new Date(secs * 1000).toLocaleString();
    const why = s?.off_because ? `Off for now: ${s.off_because} is set where Kavex started.` : null;
    const reports = !this.showData || !s?.enabled ? [] : [
      ...s.queued.map((r, i) => this.report(t, `st-tq-${i}`, `Waiting to send: ${r.day}`, "Sent as is, soon.", r)),
      s.draft ? this.report(t, "st-td", "Today so far", "A draft: it changes until the day ends (UTC), then goes out once.", s.draft) : null,
      s.last_sent ? this.report(t, "st-tl", `Last sent: ${s.last_sent.report.day}`, `Sent ${at(s.last_sent.at)}.`, s.last_sent.report) : null,
    ].filter(Boolean);
    return section(t, "Usage data",
      card(t,
        row(t, "Share anonymous usage data",
          why ?? "Once a day: which agents and features you use, how many spaces and tabs, your system and Kavex's version. Never what's in your terminals, never names of files, folders or projects.",
          toggle(t, "st-telemetry", on, (_e, cx) =>
            this.change((p) => {
              if (on) p.telemetry = false;
              else delete p.telemetry;
            }, cx))),
        row(t, "What we send", s && !s.sends ? "Kavex never sends this. It's only shown here." : "Exactly what leaves your computer, word for word.",
          button(t, "st-telemetry-show", this.showData ? "Hide" : "Show", "secondary", { onClick: (_e, cx) => {
            this.showData = !this.showData;
            cx.notify();
          } })),
        reports.length ? v_flex().w_full().px(12).pb(12).gap(8).children(reports) : null),
      this.showData && !s?.enabled ? note(t, "Nothing is collected or sent while it's off.") : null);
  }

  // ----------------------------------------------------------------------

  navRow(t, id, icon, title, on, onClick, mark = false) {
    return h_flex().id(id).h(30).flex_none().pl(8).pr(12).gap(10).items_center().rounded(9).cursor_pointer()
      .text_color(on ? t.foreground : t.text_secondary)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click(onClick)
      .child(h_flex().size(20).flex_none().items_center().justify_center().child(svg(icon).size(16)))
      .child(div().flex_1().min_w(0).truncate().text_size(13).child(title))
      .when(mark, (el) => el.child(div().size(6).flex_none().rounded(3).bg(t.accent)));
  }

  nav(t) {
    const u = updates();
    const waiting = Boolean(u.app.ready || (u.core.ready && !u.core.managed));
    const mac = window()?.platform === "macos";
    return v_flex().w(272).flex_none().h_full().px(4).pt(6).gap(1)
      // The window's own buttons sit over the top left on macOS.
      .when(mac, (el) => el.child(div().h(30).flex_none()))
      .child(this.navRow(t, "st-close", kx("back"), "Back", false, () => this.dismiss()).mt(8).mb(14).tooltip("Close settings (Esc)"))
      .children(SECTIONS.map((s) => this.navRow(t, `st-s-${s.id}`, s.icon, s.title, s.id === this.section, (_e, cx) => this.show(s.id, cx), s.id === "updates" && waiting)))
      .child(div().flex_1())
      .child(this.navRow(t, "st-feedback", kx("chat"), "Send feedback", false, () => { closeOverlay(props()?.overlay); run("app.feedback"); }).mb(6));
  }

  page(t, cx) {
    if (this.section === "look") return this.look(t, cx);
    if (this.section === "machines") return this.machines(t);
    if (this.section === "recovery") return this.recoveryPage?.render() ?? div();
    if (this.section === "alerts") return this.alerts(t);
    if (this.section === "privacy") return this.privacy(t);
    return this.updates(t);
  }

  render(cx) {
    const t = look(theme());
    const title = SECTIONS.find((s) => s.id === this.section)?.title ?? "";
    return h_flex()
      .id("settings")
      .track_focus(this.handle)
      .size_full()
      .p(8)
      .gap(8)
      .bg(t.canvas)
      .text_size(13)
      .text_color(t.foreground)
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.machineEdit) {
          if (k === "escape") this.machineEdit = null;
          else return;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape") {
          if (this.picking) this.picking = null;
          else return this.dismiss();
          this.handle.focus();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(this.nav(t))
      .child(div().flex_1().min_w(0).h_full().rounded(16).overflow_hidden().bg(t.panel)
        .child(div().id("st-body").size_full().overflow_y_scrollbar()
          .child(h_flex().w_full().justify_center().px(28).pt(44).pb(40)
            .child(v_flex().w_full().max_w(640).min_w(0).gap(28)
              .child(pageTitle(t, title))
              .child(this.page(t, cx))))));
  }
}
