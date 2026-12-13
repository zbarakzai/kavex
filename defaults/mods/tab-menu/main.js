// Right-click on a tab or a group's name: its color, group and name in one list.
// Opened as a popup with props { tabs, space, machine, cwd } (a tab, with any selected
// beside it), { tabs, agent: true, title } (just color and rename for one agent's tab),
// { worker, agent: true, title } (a parked worker with no tab),
// { group } (a group), or { tabs, make: true } (a new group for them). A color
// fills that tab's or group's own background, applies as it's clicked and moves nothing; the
// menu stays, to try another. A new group changes nothing until it's created. All of it edits
// what's shared; the tab bar keeps the tabs in line with that. `from` names the button that
// opened the menu, so a second press on it shuts it.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, openOverlay, theme, keys, spaces, shared, setShared, layout, window } from "herdr";
import { look, GROUP_COLORS, groupHue, tabHue, kx, menuItem, menuSeparator, inputFrame, MONO } from "./look.js";
import { HUES, firstAmongGroups, leastUsed, moves } from "./groups.js";
import { editWorker, workerStyles } from "./worker.js";

const H = (name) => `mods/workspace-chrome/icons/heroicons/${name}.svg`;

const groups = () => shared("tab.groups") ?? {};
const edit = (id, change) => setShared("tab.groups", { ...groups(), [id]: { ...groups()[id], ...change } });
const painted = () => shared("tab.colors") ?? {};

const hasTabsColumn = (node) => node?.id === "tabs-column" && node.content?.mod === "tabs-column"
  || Boolean(node?.children?.some(hasTabsColumn));

const home = (tab) => Object.values(groups()).find((g) => g.tabs.includes(tab));

// Sets or clears the tabs' own color. Clear in a filled group has to say so, or the group's shows.
function paint(tabs, color) {
  const next = { ...painted() };
  for (const id of tabs) {
    if (color || home(id)?.fill) next[id] = color ?? "none";
    else delete next[id];
  }
  setShared("tab.colors", next);
}

// Groups with these tabs out of them; one left empty goes.
function without(tabs) {
  const left = Object.entries(groups()).map(([id, g]) => [id, { ...g, tabs: g.tabs.filter((t) => !tabs.includes(t)) }]);
  return Object.fromEntries(left.filter(([, g]) => g.tabs.length));
}

// The key bound to a command, as people press it: "Ctrl+Shift+G", "⌃⇧G" on a Mac.
function shortcut(name) {
  const k = keys().find((b) => b.section === "global" && b.action === name);
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" } : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map((stroke) => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map((m) => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter((m) => held.has(m)).map((m) => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

// A menu row as the boards draw it: the kit's item with 10 px sides, its icon in the secondary
// grey and its shortcut in mono 10.5 (the kit's are muted and 11).
function item(k, id, { icon, hint, ...rest }) {
  const tone = rest.disabled ? k.text_faint : rest.danger ? k.failed_text : k.text_secondary;
  return menuItem(k, id, { ...rest, glyph: rest.glyph ?? (icon ? svg(icon).size(16).flex_none().text_color(tone) : null) }).px(10)
    .when(Boolean(hint), (el) => el.child(div().flex_none().font_family(MONO).text_size(10.5).text_color(k.muted).child(hint)));
}

export default class TabMenu extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.at = -1; // the row the arrow keys are on: none until they're used
    this.closing = false;
    this.from = p.from;
    this.handle = cx.focus_handle();
    if (p.group) this.name(p.group, cx);
    else if (p.make) this.draft(cx);
    else this.handle.focus();
  }

  async close() {
    if (this.from) setShared("popup.closed", { from: this.from, at: Date.now() });
  }

  // A new group: until it's created it's only this menu's, so picking a name and a color moves
  // nothing. Its name starts in the color least used, to stand apart, and its tabs stay clear
  // unless a color is picked.
  draft(cx) {
    this.making = { tabs: props().tabs, color: leastUsed(HUES, groups()), fill: false };
    this.input = InputState.new({ value: "", placeholder: "Name this group" });
    this.input.on("submit", () => this.create());
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
  }

  create() {
    const { tabs, color, fill } = this.making, id = `g${Date.now().toString(36)}`, left = without(tabs);
    const order = (spaces().find((s) => s.id === props().space)?.tabs ?? []).map((c) => c.id);
    const right = shared("tabs.placement") === "right" && hasTabsColumn(layout());
    const steps = right ? moves(order, firstAmongGroups(order, left, tabs)) : [];
    if (steps.length) setShared("tabs.hold", Date.now() + 1000);
    setShared("tab.groups", { ...left, [id]: { name: this.input.value().trim(), color, fill, folded: false, tabs } });
    setShared("tabs.picked", []);
    for (const step of steps) run("tab.move", step);
    closeOverlay(props().overlay);
  }

  name(id, cx) {
    this.group = id;
    const value = groups()[id]?.name ?? "";
    this.input = InputState.new({ value, placeholder: "Name this group" });
    if (value) this.input.set_selected_range({ start: 0, end: value.length });
    this.input.on("change", () => edit(id, { name: this.input.value() }));
    this.input.on("submit", () => closeOverlay(props().overlay));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
  }

  join(id) {
    const { tabs } = props(), left = without(tabs);
    setShared("tab.groups", { ...left, [id]: { ...groups()[id], tabs: [...(left[id]?.tabs ?? []), ...tabs] } });
  }

  // A tab's rows. `keep`: the menu stays open.
  tabRows(k) {
    const p = props() ?? {}, tabs = p.tabs ?? [], one = tabs.length === 1;
    const rename = {
      icon: kx("pencil"), label: "Rename", key: p.worker ? null : "tab.rename",
      act: () => {
        const args = { id: tabs[0] };
        if (!p.worker && !p.agent) return run("tab.rename", args);
        // A split tab can show another agent. Start with the title of the row that was clicked.
        const target = p.worker
          ? { worker: p.worker, title: "Rename agent", value: workerStyles()[p.worker]?.name ?? p.title ?? "",
              hint: "Leave blank to restore the original title." }
          : { command: { name: "tab.rename", args }, title: "Rename tab", value: p.title ?? "" };
        openOverlay({ mod: "prompt", kind: "dialog", width: 400, props: target });
      },
    };
    if (p.agent || p.worker) return [rename];
    const all = groups();
    const inGroup = tabs.some((id) => Object.values(all).some((g) => g.tabs.includes(id)));
    const here = (spaces().find((s) => s.id === p.space)?.tabs ?? []).map((c) => c.id);
    const others = Object.entries(all).filter(([, g]) => g.tabs.some((id) => here.includes(id)) && !tabs.every((id) => g.tabs.includes(id)));
    return [
      ...(one ? [rename] : []),
      { icon: H("square-3-stack-3d"), label: one ? "New group" : `Group ${tabs.length} tabs`, keep: true, act: (cx) => this.draft(cx), key: "tabs.group" },
      ...others.map(([id, g]) => ({ dot: groupHue(k, g.color).text, label: `Add to ${g.name || "group"}`, act: () => this.join(id) })),
      ...(inGroup ? [{ icon: kx("minus"), label: one ? "Remove from group" : "Remove from groups", act: () => setShared("tab.groups", without(tabs)) }] : []),
      { line: true, icon: H("plus"), label: "New tab", act: () => run("tab.new", { space: p.space }), key: "tab.new" },
      { icon: H("x-mark"), label: one ? "Close" : `Close ${tabs.length} tabs`, act: () => tabs.forEach((id) => run("tab.close", { id })), key: "tab.close" },
    ];
  }

  groupRows(g) {
    const count = g.tabs.length, id = this.group;
    return [
      { icon: H("plus"), label: "New tab in group", act: () => openOverlay({ mod: "new-menu", kind: "popup", width: 280, height: 512, props: { group: id } }) },
      { icon: H(g.folded ? "chevron-down" : "chevron-right"), label: g.folded ? "Unfold" : "Fold", act: () => edit(id, { folded: !g.folded }), key: "tabs.fold" },
      { icon: kx("minus"), label: "Ungroup", act: () => { const { [id]: _, ...rest } = groups(); setShared("tab.groups", rest); } },
      this.closing
        ? { icon: H("x-mark"), label: `Close ${count === 1 ? "this tab" : `all ${count} tabs`}`, danger: true, act: () => g.tabs.forEach((tab) => run("tab.close", { id: tab })) }
        : { icon: H("x-mark"), label: "Close group", keep: true, act: () => { this.closing = true; } },
    ];
  }

  draftRows() {
    return [{ icon: H("square-3-stack-3d"), label: "Create group", hint: "Enter", keep: true, act: () => this.create() }];
  }

  choose(row, cx) {
    if (!row.keep) closeOverlay(props().overlay);
    row.act(cx);
    cx.notify();
  }

  // Keep all the colors on one line. Each dot has a larger hit area and a ring when selected.
  swatches(k, on, pick, label) {
    const swatch = (name) => {
      const color = name === "rose" ? "violet" : name;
      const hue = name ? k.groups[name] : null, chosen = on === hue;
      const title = name ? name[0].toUpperCase() + name.slice(1) : "No color";
      const apply = (_e, cx) => { pick(color); cx.notify(); };
      return h_flex().id(`color-${color ?? "none"}`).size(24).flex_none().items_center().justify_center().rounded(12)
        .role("button").tab_index(0).tooltip(title).accessibility_label(chosen ? `${title}, selected` : title)
        .border(1.5).border_color(chosen ? k.foreground : k.clear).cursor_pointer()
        .when(!chosen, (el) => el.hover((s) => s.border_color(k.muted)))
        .focus((s) => s.bg(k.hover_strong))
        .on_click(apply)
        .on_key_down((e, cx) => {
          if (e.key !== "enter" && e.key !== "space") return;
          cx.stop_propagation();
          apply(e, cx);
        })
        .child(hue ? div().size(16).rounded(8).bg(hue.text) : div().relative().size(16).rounded(8)
          .child(svg("mods/workspace-chrome/icons/no-color.svg").absolute().left(-2).top(-2).size(20).text_color(k.muted)));
    };
    return h_flex().h(34).gap(4).flex_none().items_center().justify_center().accessibility_label(label)
      .children(GROUP_COLORS.map(swatch)).child(swatch(null));
  }

  // The tabs' color: null when they have none, undefined when they differ.
  tabColor(k, tabs) {
    const hues = tabs.map((id) => tabHue(k, painted()[id], home(id)));
    return hues.every((hue) => hue === hues[0]) ? hues[0] : undefined;
  }

  row(row, i, k) {
    return v_flex().flex_none()
      .when(row.line && i > 0, (el) => el.child(menuSeparator(k)))
      .child(item(k, `tm-${i}`, {
        icon: row.icon, label: row.label, danger: row.danger,
        // A group's dot, in the 16 px an icon takes.
        glyph: row.dot ? h_flex().size(16).flex_none().items_center().justify_center().child(div().size(9).rounded(5).bg(row.dot)) : null,
        selected: i === this.at && !this.group && !this.making,
        hint: row.hint ?? (row.key ? shortcut(row.key) : ""),
        onClick: (_e, cx) => this.choose(row, cx),
      }));
  }

  render(cx) {
    const k = look(theme()), { tabs = [], worker } = props() ?? {};
    const g = this.group ? groups()[this.group] : null, naming = g ?? this.making;
    const list = this.group ? (g ? this.groupRows(g) : []) : this.making ? this.draftRows() : this.tabRows(k);
    // A pick colors the name and fills the tabs. None clears the tabs; a name always has a color.
    const pick = (c) => {
      const change = c ? { color: c, fill: true } : { fill: false };
      if (this.making) Object.assign(this.making, change);
      else edit(this.group, change);
    };
    return v_flex().id("tab-menu").track_focus(this.handle).w_full().min_h(0).p(6).text_size(13)
      .on_key_down((e, cx) => {
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (this.group || this.making) return;
        else if (e.key === "down") this.at = (this.at + 1) % list.length;
        else if (e.key === "up") this.at = (Math.max(this.at, 0) + list.length - 1) % list.length;
        else if (e.key === "enter" && list[this.at]) this.choose(list[this.at], cx);
        else return;
        cx.notify();
      })
      .when(Boolean(naming), (el) => el
        .child(div().p(4).flex_none().child(inputFrame(k, { focused: true })
          .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(k.foreground))))
        .child(this.swatches(k, naming.fill ? groupHue(k, naming.color) : null, pick, "Group color"))
        // A draft's one row sits right under its colors.
        .when(!this.making, (el) => el.child(menuSeparator(k))))
      .when(!naming && !this.group, (el) => el
        .child(worker
          ? this.swatches(k, tabHue(k, workerStyles()[worker]?.color), c => editWorker(worker, "color", c), "Agent color")
          : this.swatches(k, this.tabColor(k, tabs), (c) => paint(tabs, c), tabs.length === 1 ? "Tab color" : "Tab colors"))
        .child(menuSeparator(k)))
      .children(list.map((row, i) => this.row(row, i, k)));
  }
}
