// Add a machine: the hosts in ~/.ssh/config to pick from (or type one),
// each added with one click (`hc machine add`). When the machine needs
// something first (herdr-core installed there, a password, a new host
// key), the same command opens in a small terminal window where you answer
// it; the list sees the machine once it's added. Opened as a dialog
// (`mod.open machine-add`); the sidebars' Add machine and the welcome
// open it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { hc, exec, home, readTextFile, theme, props, closeOverlay, openOverlay } from "herdr";
import { button, card, iconButton, inputFrame, keyHint, look, MONO, sectionLabel, spinner } from "./look.js";

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;

const ROW = 40; // a 36 px row and the 4 px between rows
const MOST = 280;

// A row's state, in the mono capitals of a status: what's happening to that host now.
const rowState = (color, label, busy) => h_flex().flex_none().gap(6).items_center().font_family(MONO).text_size(10.5).text_color(color)
  .when(Boolean(busy), (el) => el.child(busy))
  .child(label);

// Host entries people can pick: named ones, not patterns.
function parseConfig(text) {
  const hosts = [];
  let cur = null;
  for (const raw of (text ?? "").split("\n")) {
    const m = raw.trim().match(/^([^\s#=]+)\s*=?\s*(.*)$/);
    if (!m) continue;
    const [key, value] = [m[1].toLowerCase(), m[2].trim()];
    if (key === "host" || key === "match") {
      const names = key === "host" ? value.split(/\s+/).filter((h) => h && !/[*?!]/.test(h)) : [];
      cur = names.length ? { alias: names[0], aliases: names.slice(1), hostname: null, user: null } : null;
      if (cur) hosts.push(cur);
    } else if (cur && key === "hostname") cur.hostname = value;
    else if (cur && key === "user") cur.user = value;
  }
  return hosts;
}

export default class MachineAdd extends View {
  init(_props, cx) {
    this.hosts = null;
    this.added = [];
    this.state = {}; // target -> "adding" | "terminal" | error text
    this.typed = "";
    this.input = InputState.new({ placeholder: "user@host" });
    this.input.on("change", (_e, cx) => { this.typed = this.input.value(); cx.notify(); });
    this.input.on("submit", (_e, cx) => this.add(this.typed, cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    if (props()?.part !== "bar") {
      this.input.focus();
      cx.timer.after(600, () => this.input.focus());
    }
    this.macs = {}; // target -> { name, core } for an added Mac
    this.opened = {};
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      this.hosts = parseConfig(await readTextFile(`${home()}/.ssh/config`).catch(() => null));
      await this.refresh();
      cx.notify();
    });
    // While a terminal finishes an add, the list catches up.
    cx.timer.every(3000, (cx) => {
      if (!Object.values(this.state).includes("terminal")) return;
      cx.spawn(async (cx) => {
        await this.refresh();
        cx.notify();
      });
    });
  }

  async refresh() {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      this.added = r?.code === 0 ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary) : [];
    } catch {
      this.added = [];
    }
    for (const m of this.added) {
      if (this.state[m.target] !== "terminal") continue;
      delete this.state[m.target];
      await this.checkMac(m.target);
    }
  }

  isAdded(target) {
    return this.added.some((m) => m.target === target || m.name === target || m.host === target);
  }

  add(target, cx) {
    target = target.trim();
    if (!target || this.state[target] === "adding") return;
    this.state[target] = "adding";
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["machine", "add", target, "--json"]).catch((e) => ({ code: 1, stderr: String(e), stdout: "" }));
      let why = null;
      try {
        why = r.code === 0 ? null : (JSON.parse(r.stdout || r.stderr).error ?? { message: (r.stderr || r.stdout).trim() });
      } catch {
        why = { message: (r.stderr || r.stdout || "it didn't answer").trim() };
      }
      if (!why) {
        delete this.state[target];
        this.input.set_value("");
        this.typed = "";
        await this.refresh();
        await this.checkMac(target);
      } else if (["hc_missing", "incompatible", "login_needed", "auth_failed", "host_key"].includes(why.kind) || /password|passphrase|host key|permission denied|login/i.test(why.message ?? "")) {
        this.state[target] = "terminal";
        await this.inTerminal(target);
      } else this.state[target] = why.message || "it didn't work";
      await this.refresh();
      cx.notify();
    });
  }

  // macOS asks on its own screen before anything reads Desktop, Documents
  // or Downloads, and the asking program waits: say so once, with the way
  // to allow it for good.
  async checkMac(target) {
    const m = this.added.find((x) => x.target === target || x.name === target);
    if (!m) return;
    const r = await exec("sh", ["-c", 'uname; command -v herdr-core || echo "$HOME/.local/bin/herdr-core"'], { on: m.name }).catch(() => null);
    const [os, core] = (r?.stdout ?? "").trim().split("\n");
    if (os === "Darwin") this.macs[target] = { name: m.name, core: core ?? "~/.local/bin/herdr-core" };
  }

  // Inside the hosts card, so a step lighter than it: the raised grey.
  macCard(k, target) {
    const mac = this.macs[target];
    return v_flex().mx(4).mb(4).p(16).gap(10).rounded(14).bg(k.raised)
      .child(div().font_semibold().text_color(k.foreground).child(`${mac.name} is a Mac: allow its folders once`))
      .child(div().line_height("20px").text_color(k.text_secondary)
        .child("macOS asks on the Mac's own screen before an agent reads Desktop, Documents or Downloads, and waits until someone answers. Give herdr-core Full Disk Access there and it never asks again:"))
      .child(div().px(12).py(6).rounded(10).bg(k.well).font_family(MONO).text_size(11.5).text_color(k.foreground).child(mac.core))
      .child(h_flex().gap(10).items_center()
        .child(button(k, `ma-mac-${target}`, `Open the setting on ${mac.name}`, "primary", {
          onClick: (_e, cx) => {
            exec("open", ["x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles"], { on: mac.name }).catch(() => null);
            this.opened[target] = true;
            cx.notify();
          },
        }))
        .when(Boolean(this.opened[target]), (el) => el.child(div().text_size(12).text_color(k.muted).child("It's open on the Mac's screen."))));
  }

  // The same add in a terminal, for what only the person can answer. Its bar takes the first 32 px
  // of the dialog, and 6 px all round set the terminal in from the frame.
  async inTerminal(target) {
    const r = await hc(["run", "--bg", "--json", "--no-parent", "--name", `add-${target.replace(/[^a-z0-9_-]/gi, "-").toLowerCase()}`.slice(0, 32), "--", "hc", "machine", "add", target]).catch(() => null);
    let address = null;
    try {
      address = r?.code === 0 ? JSON.parse(r.stdout).address : null;
    } catch {}
    if (!address) {
      this.state[target] = "Couldn't open a terminal for it. Run `hc machine add " + target + "` in one.";
      return;
    }
    openOverlay({
      kind: "dialog",
      key: `machine-add-${target}`,
      width: 640,
      height: 300,
      layout: {
        type: "column",
        padding: 6,
        children: [
          { type: "block", size: { px: 32 }, content: { mod: "machine-add", props: { part: "bar", target } } },
          { type: "block", radius: 11, content: { terminal: address } },
        ],
      },
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  key(e, cx) {
    if (e.key === "escape") { this.close(); cx.stop_propagation(); }
  }

  // The terminal window's title bar. The dialog's 6 px padding is already around it.
  bar(k) {
    return h_flex()
      .size_full()
      .pl(10)
      .pr(2)
      .pb(6)
      .gap(8)
      .items_center()
      .text_size(13)
      .child(div().flex_1().min_w(0).truncate().font_medium().text_color(k.foreground).child(`Adding ${props().target}: answer it here`))
      .child(iconButton(k, "ma-bar-close", I("heroicons/x-mark"), { label: "Close", onClick: () => closeOverlay(props().overlay) })
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation()));
  }

  row(k, target, label, sub) {
    const st = this.state[target], done = this.isAdded(target), idle = !done && !st;
    const failed = typeof st === "string" && !["adding", "terminal"].includes(st);
    const right = done ? rowState(k.done, "ADDED")
      : st === "adding" ? rowState(k.text_secondary, "CONNECTING", spinner(k, 10))
      : st === "terminal" ? rowState(k.status.blocked.fg, "WAITING IN ITS TERMINAL")
      : button(k, `ma-add-${target}`, "Add", "secondary", { small: true, onClick: (_e, cx) => this.add(target, cx) });
    return v_flex().flex_none()
      .child(h_flex().id(`ma-row-${target}`).h(36).pl(10).pr(6).gap(10).flex_none().items_center().rounded(9)
        .when(idle, (el) => el.cursor_pointer().hover((s) => s.bg(k.hover)).on_click((_e, cx) => this.add(target, cx)))
        .child(h_flex().size(20).flex_none().items_center().justify_center().text_color(k.muted).child(svg(I("heroicons/server-stack")).size(16)))
        .child(div().flex_none().text_color(k.foreground).child(label))
        .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(k.muted).child(sub ?? ""))
        .child(right))
      .when(failed, (el) => el.child(div().pl(40).pr(10).pb(6).text_size(12).text_color(k.failed_text).child(st)))
      .when(Boolean(this.macs[target]), (el) => el.child(this.macCard(k, target)));
  }

  render() {
    const k = look(theme());
    if (props()?.part === "bar") return this.bar(k);
    const hosts = this.hosts ?? [], typed = this.typed.trim(), trouble = typed ? this.state[typed] : null;
    const failed = typeof trouble === "string" && !["adding", "terminal"].includes(trouble);
    const note = this.hosts === null ? "Reading ~/.ssh/config…" : hosts.length ? null : "No hosts in your ssh config. Type one below.";
    return v_flex().id("machine-add").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().min_h(0).p(20).gap(14).text_size(13).text_color(k.foreground)
      .child(div().flex_none().text_size(15).font_semibold().child("Add a machine"))
      .child(div().flex_none().line_height("20px").text_color(k.text_secondary)
        .child("A VPS, a Mac mini, a box at home: Kavex reaches it over ssh, and agents there keep running while your laptop sleeps."))
      .child(note
        ? card(k).flex_none().rounded(14).px(18).py(14).child(div().text_color(k.muted).child(note))
        : card(k).min_h(0).flex_shrink(1).rounded(14).p(8).gap(4)
          .child(div().px(10).py(4).child(sectionLabel(k, "From your ssh config")))
          // A dialog is as tall as its content, and a scroller adds nothing to that: it collapses to no
          // height. So the list is only a scroller, at its full room, once the rows won't fit.
          .child(v_flex().id("ma-hosts").gap(4)
            .when(hosts.length * ROW > MOST, (list) => list.h(MOST).min_h(0).overflow_y_scroll())
            .children(hosts.map((h) => this.row(k, h.alias, h.alias, [h.user, h.hostname].filter(Boolean).join("@") || (h.aliases.length ? `also ${h.aliases.join(", ")}` : ""))))))
      .child(card(k).flex_none().rounded(14).pt(8).px(8).pb(10).gap(8)
        .child(div().px(10).py(4).child(sectionLabel(k, "Or type how ssh reaches it")))
        .child(h_flex().px(4).gap(8).items_center()
          .child(inputFrame(k, { focused: this.inputFocused, error: failed }).flex_1().min_w(0)
            .child(Input.new(this.input).flex_1().h_full().font_family(MONO).text_size(12).text_color(k.foreground)))
          .child(button(k, "ma-add-typed", "Add", "primary", { disabled: !typed, busy: trouble === "adding", onClick: (_e, cx) => this.add(this.typed, cx) })))
        .when(trouble === "terminal", (el) => el.child(div().px(4).child(rowState(k.status.blocked.fg, "WAITING IN ITS TERMINAL"))))
        .when(failed, (el) => el.child(div().px(4).text_size(12).text_color(k.failed_text).child(trouble))))
      .child(h_flex().flex_none().items_center()
        .child(keyHint(k, "Enter", "Add"))
        .child(div().flex_1())
        .child(keyHint(k, "Esc", "Leave")));
  }
}
