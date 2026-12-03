import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, spaces, panes, machines, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared } from "herdr";
import { look, kx, agentLogo, menuItem, menuSeparator, MONO } from "./look.js";

const ROW = 30; // a row's height: the menu's height counts in them

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" } : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map(stroke => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map(m => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter(m => held.has(m)).map(m => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

export default class NewMenu extends View {
  init(_props, cx) {
    this.machine = spaces().find(s => s.active)?.machine ?? null;
    const cache = `new-menu.agents:${this.machine ?? ""}`;
    const agents = shared(cache);
    this.agents = Array.isArray(agents) ? agents : [];
    this.from = props()?.from;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      const found = await this.refreshAgents(cache);
      // Keep the numbered shortcuts tied to the rows shown when the menu opened.
      if (this.agents.length) return;
      this.agents = found;
      this.failed = found.length === 0;
      cx.notify();
    });
  }

  async refreshAgents(cache) {
    const on = this.machine;
    const ready = () => on === null || machines().some(m => m.name === on && m.layout === "ready");
    if (!ready()) return [];
    // The latest lookup owns the cache, even if an earlier popup's lookup finishes later.
    const lookup = String(Number(sessionStorage.getItem(cache) ?? 0) + 1);
    sessionStorage.setItem(cache, lookup);
    const found = await knownAgents({ on }).catch(() => []);
    if (!ready()) return [];
    if (found.length && sessionStorage.getItem(cache) === lookup) setShared(cache, found);
    return found;
  }

  // `from` names the button that opened this: a second press on it shuts the menu.
  async close() {
    if (this.from) setShared("popup.closed", { from: this.from, at: Date.now() });
  }
  // A row as the board draws it: the kit's menu item with 10 px sides, a 16 px icon in the
  // secondary grey (or the agent's 18 px logo), and its key in mono 10.5.
  row(k, id, glyph, name, action, hint = "", enabled = true) {
    return menuItem(k, id, { glyph, label: name, disabled: !enabled, onClick: () => { closeOverlay(props().overlay); action(); } }).h(ROW).px(10)
      .when(Boolean(hint), el => el.child(div().flex_none().font_family(MONO).text_size(10.5).text_color(k.muted).child(hint)));
  }

  icon(k, path, enabled = true) {
    return svg(path).size(16).flex_none().text_color(enabled ? k.text_secondary : k.text_faint);
  }
  // Opened from a group's menu (props `group`): the new tab joins it.
  open(args) {
    const space = spaces().find(s => s.active);
    if (args.argv && (space?.machine ?? null) !== this.machine) return;
    const { group } = props(), groups = shared("tab.groups") ?? {};
    if (groups[group]) setShared("tab.groups", { ...groups, [group]: { ...groups[group], adopt: true } });
    run("tab.new", { space: space?.id, ...args });
  }

  render() {
    const k = look(theme());
    const space = spaces().find(s => s.active);
    const installed = this.agents.filter(a => a.installed);
    const choices = [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    const tool = (path) => this.icon(k, path, Boolean(space));
    // 6 padding each end, Terminal, the caption (26), the agents, the line (11) and three rows.
    return v_flex().min_h(0).w_full().h(Math.min(491, 12 + 26 + 11 + 4 * ROW + Math.max(1, choices.length) * ROW)).p(6).text_size(13)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        closeOverlay(props().overlay);
        this.open({ name: agent.name, argv: agent.run });
      })
      .child(this.row(k, "terminal", this.icon(k, kx("term")), "Terminal", () => this.open({}), shortcut("tab.new")))
      .child(h_flex().h(26).px(10).flex_none().items_center().text_size(12).text_color(k.muted).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        // An agent's own round logo, 18 px, in the 16 px an icon takes.
        .children(choices.map((a, i) => this.row(k, a.key, h_flex().size(16).flex_none().items_center().justify_center().child(agentLogo(a, 18, k).when(!a.installed, el => el.opacity(0.5))), a.name,
          () => this.open({ name: a.name, argv: a.run }), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.agents.length === 0, el => el.child(div().px(10).py(6).text_color(k.muted).child(this.failed ? "Could not load agents" : "Checking installed agents…"))))
      .child(menuSeparator(k))
      .child(this.row(k, "space", this.icon(k, "mods/workspace-chrome/icons/heroicons/plus.svg"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row(k, "worktree", tool(kx("branch")), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 460, height: 220, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space)))
      .child(this.row(k, "worktree-open", tool(kx("branch")), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 520, height: 360, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space)));
  }
}
