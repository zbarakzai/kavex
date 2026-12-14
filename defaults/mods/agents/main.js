// Agents under a label per space, which folds to a count; sub-agents hang off a rail under their
// parent, and a parent takes its most urgent sub-agent's place. By priority, what needs you comes
// first, and its space with it; grouped by space, the spaces keep their order. The menu can also limit the list
// to this space. A viewed done agent stays where done sits until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, focused, spaces, machines, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, layout } from "herdr";
import { look, tabHue, soft, duration, sectionLabel, agentLogo, agentRing, spinner, iconButton, menuItem, menuCaption, menuSeparator, kx, MONO } from "./look.js";
import { tooltip, railTooltip } from "./tooltip.js";
import { DETAIL_GAP, STATUS_GAP, STATUS_SIZE, fitRow } from "./fit.js";
import { AgentDrag, manualOrder, ROW, ROW_GAP, HEADING, GROUP_GAP, SETTLE_MS, BAR } from "./order.js";
import { conversationTitle, UNTITLED } from "./titles.js";
import { workerKey, workerStyles } from "./worker.js";
import { dropdown } from "./dropdown.js";
import { EMPTY_ART_MIN_HEIGHT, emptyState } from "./empty.js";
import { Sessions, hasSession } from "./sessions.js";
import { TerminalNotes } from "./notes.js";
import { NotesStatus } from "./notes-status.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => {
  const sidebar = find(layout(), "sidebar");
  return Math.min(sidebar?.size?.px ?? Infinity, sidebar?.max ?? Infinity) < 160;
};

const RANK = { failed: 4, blocked: 4, done: 3, working: 2, idle: 1 };
// Idle has a visible label too, but only these states call for attention on folded rows.
const LOUD = new Set(["blocked", "failed"]);
// The rail's agent: a 26 px coin in a 32 px slot, whose ring (the orbit) clears the coin by 2 px.
const RAIL_SLOT = 32, RAIL_COIN = 26, RAIL_GLYPH = 16;
const RAIL_ICONS = "mods/workspace-chrome/icons";
const RAIL_TRACK = `${RAIL_ICONS}/ring/track.svg`, RAIL_TERMINAL = `${RAIL_ICONS}/terminal.svg`;
const agentIcon = name => `mods/agents/icons/${name}.svg`;
// Center child rails under the 24 px logo. A child starts 10 px past its rail.
const RAIL = 17, LEVEL = 24, HANG = 10;
const ICON = (name) => `mods/workspace-chrome/icons/${name}.svg`;

// Keep the row's own click (focus or peek) separate from the controls inside it.
const stopPress = (_e, cx) => cx.stop_propagation();
function rowButton(el, label, activate) {
  const press = (_event, cx) => {
    cx.stop_propagation();
    activate(cx);
  };
  return el.role("button").tab_index(0).cursor_pointer().accessibility_label(label)
    .on_mouse_down("left", stopPress)
    .on_click(press)
    .on_key_down((event, cx) => {
      if (event.key === "enter" || event.key === "space") press(event, cx);
    });
}

// agents() folds a program's own "error" into blocked; terminals() still has the word.
const failed = (a, words) => (words.get(a.address) === "error" ? "failed" : a.status);
// A nested sub-agent uses its raw word. It reports to its parent, whose done is the news.
const kidStatus = (k) => {
  const s = k.status;
  return s === "error" ? "failed" : s === "done" ? "idle" : s;
};
const SORTS = [
  { id: "priority", label: "Priority", icon: "heroicons/clock" },
  { id: "grouped", label: "Grouped by space", icon: "heroicons/square-3-stack-3d" },
  { id: "manual", label: "Manual", icon: "heroicons/bars-3" },
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
// Padding, caption, sort rows, separator, and the space filter.
const SORT_HEIGHT = 2 * 6 + 26 + SORTS.length * 30 + 11 + 30;
const SCOPE = "agents.scope";
const scopedOf = () => shared(SCOPE) === "space";

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.notes) {
      this.notes = new TerminalNotes(props(), cx);
      return;
    }
    if (props()?.sortMenu) return;
    if (props()?.session) return this.initDropdown(cx);
    this.folded = new Set();
    this.drags = 0;
    this.said = new Set(); // agents whose status icon is open to its word
    this.showEmptyArt = false;
    // Each agent's last state and when it changed (ms), kept across restarts.
    this.changed = JSON.parse(localStorage.getItem("changed") ?? "{}");
    this.pins = JSON.parse(localStorage.getItem("pins") ?? "[]");
    this.sessions = new Sessions();
    this.sessions.start(cx);
    cx.timer.every(30000, (cx) => cx.notify());
    this.notesStatus = new NotesStatus();
    this.notesStatus.start(cx);
  }

  initDropdown(cx) {
    const { session, overlay } = props();
    this.sessions = new Sessions(session);
    this.sessions.start(cx);
    cx.timer.every(2000, () => {
      if (!terminals().some((t) => t.address === session)) closeOverlay(overlay);
    });
  }

  // Until its own first read, a dropdown shows what the row knew. A row can also know an agent
  // has worked, or why its setup couldn't finish, which this copy can't: it started after that.
  drawDropdown(t) {
    const { session, first } = props();
    const shown = this.sessions.shown(session);
    const rowKnows = first.state === "waiting" && (shown.state === "empty" || shown.state === "waiting");
    return dropdown(t, shown.state === "none" || rowKnows ? first : shown);
  }

  openSession(session) {
    openOverlay({ mod: "agents", kind: "popup", width: 300, height: 200, props: { session, first: this.sessions.shown(session) } });
  }

  percent(k, id, context) {
    const measured = typeof context === "number";
    const text = measured ? `${context}%` : context;
    const label = measured ? `${text} of context used` : "Waiting for session usage";
    const value = h_flex().id(`context-${id}`).h(16).flex_none().items_center()
      .text_color(k.muted).text_size(11).font_normal()
      .rounded(3).focus(el => el.bg(k.hover_strong))
      .tooltip(label).child(text);
    return rowButton(value, `Session details · ${label}`, () => this.openSession(id));
  }

  // The logo in its working ring, which spins while the agent works. `none` has nothing true to
  // say, so then the logo is part of the row, as for an agent with no numbers; otherwise it opens
  // the session's dropdown. A sub-agent with no logo of its own gets a "›".
  logo(a, k, working, sub = false) {
    const glyph = sub && !a.program?.icon
      ? h_flex().size(18).flex_none().items_center().justify_center().rounded(9).bg(k.pill).text_size(11).text_color(k.text_secondary).child("›")
      : agentLogo(a.program, sub ? 15 : 17, k);
    return div()
      .id(`logo-${a.address}`)
      .flex_none()
      .when(hasSession(a) && this.sessions.shown(a.address).state !== "none", (el) => el.cursor_pointer().on_mouse_down("left", stopPress).on_click((_e, cx) => {
        cx.stop_propagation();
        this.openSession(a.address);
      }))
      .child(agentRing(k, glyph, { working, size: 24 }));
  }

  // The spinning logo already shows work. The timer still toggles the word.
  status(k, id, s, { time, fit, icon, open, fixed }) {
    const label = time ? `${s.word} · ${time}` : s.word;
    const line = h_flex().id(`status-${id}`).h(16).gap(icon ? STATUS_GAP : DETAIL_GAP).flex_none().items_center()
      .text_size(11).font_normal().text_color(k.muted)
      .when(fit.time, el => el.child(div().id(`time-${id}`).flex_none()
        .when(Boolean(icon), t => t.mr(DETAIL_GAP - STATUS_GAP)).child(time)))
      .when(Boolean(icon), el => el.child(svg(agentIcon(icon)).size(STATUS_SIZE).flex_none().text_color(s.fg)))
      .when(open, el => el.child(div().id(`status-${id}-word`).flex_none().font_medium()
        .text_color(icon ? s.fg : k.text_secondary).child(s.word)))
      .when(!fit.time || !open, el => el.tooltip(fit.time ? s.word : label));
    if (fixed) return line.accessibility_label(label);
    line.rounded(3).focus(el => el.bg(k.hover_strong));
    return rowButton(line, label, cx => {
      open ? this.said.delete(id) : this.said.add(id);
      cx.notify();
    });
  }

  pin(a, k) {
    const pinned = this.pins.includes(a.address);
    return iconButton(k, `pin-${a.address}`, pinned ? agentIcon("unpin") : kx("pin"), {
      size: 20, tooltip: pinned ? "Unpin" : "Pin to the top",
      onClick: (_e, cx) => {
        cx.stop_propagation();
        this.setPins(pinned ? this.pins.filter((p) => p !== a.address) : [...this.pins, a.address]);
        // The row moves away from under the pointer, and no hover-out comes.
        this.hovered = null;
        cx.notify();
      },
    }).on_mouse_down("left", stopPress);
  }

  // The little branch repeats the rails below. A folded branch carries its hidden alert.
  count(a, subs, k) {
    const open = !this.folded.has(a.address);
    const alert = !open && subs.find(({ t }) => LOUD.has(kidStatus(t)));
    const status = alert && k.status[kidStatus(alert.t)];
    const color = status ? status.fg : k.accent;
    const action = `${open ? "Collapse" : "Expand"} ${subs.length} sub-agent${subs.length === 1 ? "" : "s"}`;
    const label = status ? `${action} · ${status.word}` : action;
    const button = h_flex()
      .id(`fold-${a.address}`)
      .h(18).px(3).gap(2).flex_none().items_center().rounded(6)
      .bg(soft(color, "1c")).border_1().border_color(k.clear)
      .text_color(status ? color : k.text_secondary)
      .tooltip(label)
      .hover(el => el.bg(soft(color, "30")).text_color(status ? color : k.foreground))
      .focus(el => el.border_color(color))
      .child(svg(agentIcon("sub-agents")).size(14).flex_none().text_color(color))
      .child(div().flex_none().font_family(MONO).font_semibold().text_size(10.5).child(String(subs.length)))
      .child(svg(ICON(`heroicons/chevron-${open ? "down" : "right"}`)).size(11).flex_none());
    return rowButton(button, label, cx => {
      open ? this.folded.add(a.address) : this.folded.delete(a.address);
      cx.notify();
    });
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : (a.status ?? "idle");
      if (this.changed[a.address]?.s === s) continue;
      this.changed[a.address] = { s, at: now };
      dirty = true;
    }
    if (!dirty) return;
    // Gone and old: the list alone is empty right after a start.
    const listed = new Set(list.map((a) => a.address));
    for (const [k, c] of Object.entries(this.changed)) if (!listed.has(k) && now - c.at > 30 * 86400000) delete this.changed[k];
    localStorage.setItem("changed", JSON.stringify(this.changed));
  }

  setPins(pins) {
    this.pins = pins;
    localStorage.setItem("pins", JSON.stringify(pins));
  }

  // Drop pins and worker styles of agents that ended. Only for machines the list has heard from:
  // right after a start, or while a machine connects, its agents aren't listed yet.
  prune(all, styles) {
    const machine = (addr) => (addr.includes("/") ? addr.split("/")[0] : "");
    const heard = new Set(all.map((k) => machine(k.address)));
    const live = new Set(all.filter((k) => k.state === "live").map((k) => k.address));
    const kept = this.pins.filter((p) => !heard.has(machine(p)) || live.has(p));
    if (kept.length !== this.pins.length) this.setPins(kept);
    const saved = Object.entries(styles);
    if (!saved.length) return;
    const runs = new Set(all.filter(t => t.state === "live").map(workerKey));
    const keep = saved.filter(([key]) => !heard.has(machine(key)) || runs.has(key));
    if (keep.length !== saved.length) setShared("agents.workers", Object.fromEntries(keep));
  }

  since(a) {
    return this.changed[a.address]?.at ?? 0;
  }

  // Looking at a done agent makes it idle; it stays with Done until you leave
  // it rather than drop away under you. Any other change moves it at once.
  hold(list) {
    const cur = list.find((a) => a.focused);
    const same = cur && cur.address === this.held?.address;
    // Arriving, or any change but done turning idle, sets what it was.
    if (!same || cur.status !== "idle") this.held = cur ? { address: cur.address, rank: RANK[cur.status] ?? 0 } : null;
  }

  // A row's width: the list's, less the scrollbar's room. Before the list is measured, the sidebar's.
  rowWidth() {
    if (this.listWidth) return this.listWidth - BAR;
    const px = find(layout(), "sidebar")?.size?.px;
    return px ? px - 8 - BAR : Infinity;
  }

  rank(a) {
    const sawDone = a.address === this.held?.address && this.held.rank === RANK.done && a.status === "idle";
    return sawDone ? RANK.done : RANK[a.status] ?? 0;
  }

  sortMenu(k) {
    const on = sortOf().id;
    return v_flex()
      .w_full()
      .p(6)
      .child(menuCaption(k, "Sort agents"))
      .children(SORTS.map((s) => menuItem(k, `sort-${s.id}`, {
        icon: ICON(s.icon),
        label: s.label,
        checked: s.id === on,
        onClick: () => {
          setShared("agents.sort", s.id);
          closeOverlay(props().overlay);
        },
      })))
      .child(menuSeparator(k))
      .child(menuItem(k, "ag-scope", {
        label: "This space only",
        checked: scopedOf(),
        onClick: () => {
          setShared(SCOPE, scopedOf() ? "all" : "space");
          closeOverlay(props().overlay);
        },
      }));
  }

  peek(addr) {
    run("terminal.peek", { terminal: addr });
  }

  // Nested sub-agents of `addr`, depth first, each with the rails in front of it: "│" where an
  // ancestor's rail runs on past it, "" where it ended, then "├" or "└" for its own.
  tree(childrenByParent, addr, lead = []) {
    const kids = childrenByParent.get(addr);
    if (!kids?.length) return [];
    const out = [];
    for (let i = 0; i < kids.length; i++) {
      const k = kids[i], last = i === kids.length - 1;
      out.push({ t: k, lines: [...lead, last ? "└" : "├"], first: i === 0 });
      const sub = this.tree(childrenByParent, k.address, [...lead, last ? "" : "│"]);
      for (let j = 0; j < sub.length; j++) out.push(sub[j]);
    }
    return out;
  }

  // Pinned agents first, then a group per space, in the order the list reaches its first agent:
  // by priority the space with the most urgent agent leads.
  groups(list) {
    const pinned = this.pins.map((p) => list.find((a) => a.address === p)).filter(Boolean);
    const groups = pinned.length ? [{ id: "pinned", label: "Pinned", members: pinned }] : [];
    const bySpace = new Map();
    for (const a of list) {
      if (this.pins.includes(a.address)) continue;
      const id = `sp-${a.space}`;
      if (!bySpace.has(id)) {
        bySpace.set(id, { id, label: a.space_name || "", members: [] });
        groups.push(bySpace.get(id));
      }
      bySpace.get(id).members.push(a);
    }
    return groups;
  }

  // A group's label; it folds the group, and folded says how many it holds, amber if one needs you.
  label(g, k, first) {
    const open = !this.folded.has(g.id);
    const loud = g.members.some((a) => LOUD.has(a.status));
    return h_flex()
      .id(g.id)
      .h(HEADING)
      .px(9)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(8)
      .when(!first, (el) => el.mt(GROUP_GAP))
      .text_size(12)
      .text_color(k.muted)
      .cursor_pointer()
      .hover((s) => s.text_color(k.foreground))
      .on_click((_e, cx) => {
        if (this.drag?.moved) return;
        open ? this.folded.add(g.id) : this.folded.delete(g.id);
        cx.notify();
      })
      .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(12).flex_none())
      .child(div().min_w(0).truncate().child(g.label))
      .child(div().flex_1())
      .child(div().flex_none().text_size(11).text_color(!open && loud ? k.status.blocked.fg : k.muted).child(String(g.members.length)));
  }

  // The provider logo identifies the agent. Keep the details together under its title.
  details(a, k, { title, status, selected, now, indent = 0, subs = [] }) {
    const when = this.since(a);
    const time = !when ? null : now - when < 60000 ? "now" : duration(now - when);
    const sub = indent > 0, loud = LOUD.has(status);
    const machine = !sub && a.address.includes("/") ? a.address.split("/")[0] : null;
    const context = this.sessions.contextOf(a.address);
    const state = k.status[status] ?? k.status.idle, word = state.word;
    const fixed = loud || state === k.status.idle, open = fixed || this.said.has(a.address);
    const icon = status === "working" ? null : loud || status === "done" ? status : "pause";
    const fit = fitRow(this.rowWidth(), {
      indent, machine, context, time, icon: Boolean(icon), word: open ? word : null,
    });
    const label = [title, a.program?.name, machine, word, fit.time ? null : time].filter(Boolean).join(" · ");
    return v_flex().id(`details-${a.address}`).flex_1().min_w(0).gap(1).accessibility_label(label)
      .child(h_flex().h(17).min_w(0).gap(4).items_center()
        .child(div().id(`title-${a.address}`).flex_1().min_w(0).truncate().tooltip(label).text_size(sub ? 12.5 : 13)
          .text_color(sub && !selected && !loud && status !== "working" ? k.text_secondary : k.foreground)
          .when(selected, el => el.font_semibold()).child(title))
        // Pin appears inside the fold control so the latter never moves under the pointer.
        .when(!sub && !this.drag?.moved && this.hovered === a.address, el => el.child(this.pin(a, k)))
        .when(subs.length > 0, el => el.child(this.count(a, subs, k))))
      .child(h_flex().id(`meta-${a.address}`).h(16).min_w(0).gap(DETAIL_GAP).items_center().text_color(k.muted).text_size(11)
        .when(Boolean(machine), el => el.child(h_flex().min_w(0).gap(2).items_center()
          .child(svg(kx("server")).size(13).flex_none()).child(div().min_w(0).truncate().child(machine))))
        .when(fit.percent, el => el.child(this.percent(k, a.address, context)))
        .when(Boolean(icon) || fit.time || open, el => el.child(this.status(k, a.address, state, { time, fit, icon, open, fixed }))));
  }

  agentMenu(target, cx) {
    cx.stop_propagation();
    if (this.drag?.moved) return;
    openOverlay({ mod: "tab-menu", kind: "popup", width: 270, height: 96, props: { agent: true, ...target } });
  }

  row(a, subs, k, now, words, title, hue) {
    const status = failed(a, words);
    return h_flex()
      .id(`ag-${a.address}`)
      .h(ROW)
      .pl(5)
      .pr(8)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(9)
      .overflow_hidden()
      .when(a.focused || Boolean(hue), (el) => el.bg(a.focused ? hue?.row ?? k.selected : hue.tint))
      .when(!a.focused && !this.drag?.moved, (el) => el.hover((s) => s.bg(hue ? soft(hue.text, "32") : k.hover)))
      .cursor_pointer()
      .on_mouse_down("right", (_e, cx) => this.agentMenu({ tabs: [a.tab], space: a.space, title }, cx))
      .on_hover((on, cx) => {
        if (this.drag?.moved) return;
        if (on) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => { if (!this.drag?.moved) run("pane.focus", { pane: a.pane }); })
      .child(this.logo(a, k, status === "working"))
      .child(this.details(a, k, { title, status, selected: a.focused, subs, now }));
  }

  // A sub-agent hangs off its parent's rail.
  subRow(s, k, shown, now, styles) {
    const t = s.t, status = kidStatus(t), on = t.address === shown;
    const x = RAIL + (s.lines.length - 1) * LEVEL, top = s.first ? -4 : -1;
    const worker = workerKey(t), style = styles[worker], hue = tabHue(k, style?.color);
    const title = conversationTitle(t, t, style?.name || t.name, this.sessions.titleOf(t)) || t.template || t.address;
    // The rails of ancestors that carry on below, then its own: down to its tick if it's the last.
    const rails = s.lines.slice(0, -1).flatMap((l, i) => (l === "│" ? [div().absolute().left(RAIL + i * LEVEL).top(-1).bottom(0).w(1).bg(k.rail)] : []));
    const last = s.lines.at(-1) === "└";
    const own = div().absolute().left(x).top(top);
    return h_flex()
      .id(`sub-${t.address}`)
      .relative()
      .h(ROW)
      .pl(x + HANG)
      .flex_none()
      .cursor_pointer()
      .on_mouse_down("right", (_e, cx) => this.agentMenu({ worker, title }, cx))
      .on_click(() => this.peek(t.address))
      .children(rails)
      .child(last
        ? own.h(ROW / 2 - top).w(HANG).border_l_1().border_b_1().rounded_bl(6).border_color(k.rail)
        : own.w(1).bg(k.rail).bottom(0))
      .when(!last, el => el.child(div().absolute().left(x).top(ROW / 2).w(HANG).h(1).bg(k.rail)))
      .child(h_flex().flex_1().min_w(0).h_full().pl(2).pr(8).gap(6).items_center().rounded(8)
        .when(on || Boolean(hue), (el) => el.bg(on ? hue?.row ?? k.selected : hue.tint))
        .when(!on && !this.drag?.moved, (el) => el.hover((st) => st.bg(hue ? soft(hue.text, "32") : k.hover)))
        .child(this.logo(t, k, status === "working", true))
        .child(this.details(t, k, { title, status, selected: on, now, indent: s.lines.length * LEVEL })));
  }

  // The rail's agent: a round coin with its logo, every one the same size. Around it, an orbit
  // 2 px out says how it is: a quiet full ring for the shown agent, the working spinner while it
  // works. The shown one's coin steps a tone off the rail, as
  // the shown space's tile does, never the solid white or black. A dot at the corner when it needs
  // you or failed.
  railAgent(a, k, words, title) {
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const name = a.program?.name || a.tab_name || "Agent";
    const label = [...new Set([name, a.space_name, machine].filter(Boolean))].join(" · ");
    const status = failed(a, words), working = status === "working", on = Boolean(a.focused);
    const p = a.program;
    const glyph = !p?.icon ? svg(RAIL_TERMINAL).size(RAIL_GLYPH).flex_none().text_color(on ? k.foreground : k.text_secondary)
      : p.tint ? svg(p.icon).size(RAIL_GLYPH).flex_none().text_color(p.color ?? k.foreground)
      : image(p.icon).size(RAIL_GLYPH).flex_none();
    const coin = h_flex().id(`ag-coin-${a.address}`).size(RAIL_COIN).flex_none().items_center().justify_center().rounded(RAIL_COIN / 2)
      .bg(on ? k.pill_selected : k.pill)
      .when(!on, (el) => el.hover((s) => s.bg(k.hover_strong)))
      .child(glyph);
    const button = h_flex().id(`ag-${a.address}`).size(RAIL_SLOT).flex_none().relative().items_center().justify_center().rounded(RAIL_SLOT / 2)
      .accessibility_label(title ? `${title} · ${label}` : label).cursor_pointer()
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(on && !working, (el) => el.child(svg(RAIL_TRACK).size(RAIL_SLOT).absolute().top(0).left(0).text_color(k.text_faint)))
      .when(working, (el) => el.child(spinner(k, RAIL_SLOT).absolute().top(0).left(0)))
      .child(coin)
      .when(LOUD.has(status), (el) => el.child(div().absolute().right(0).bottom(0).size(10).rounded(5).border_2().border_color(k.canvas).bg(k.status[status].dot)));
    return title ? tooltip(`agent-${a.address}`, label, button, k, { anchor: "left_center", sub: title })
      : railTooltip(`agent-${a.address}`, label, button, k);
  }

  header(k, sort, scoped) {
    const sorting = iconButton(k, "ag-sort", kx("list"), {
      size: 26,
      label: "Sort agents",
      active: scoped,
      onClick: () => openOverlay({ mod: "agents", kind: "popup", width: 230, height: SORT_HEIGHT, props: { sortMenu: true } }),
    });
    return h_flex().h(28).flex_none().gap(1).items_center()
      .child(div().flex_1().min_w(0).px(9).child(sectionLabel(k, "Agents")))
      .child(tooltip("ag-sort", `Sort agents: ${sort.label}`, sorting, k));
  }

  endDrag(cx, event, groups) {
    const d = this.drag;
    if (!d || d.landing) return;
    if (event) d.follow(event, cx);
    else d.over = null;
    if (!d.moved) {
      this.drag = null;
      cx.notify();
      return;
    }
    this.hovered = null;
    d.landing = true;
    cx.timer.after(SETTLE_MS, cx => {
      if (this.drag !== d) return;
      if (groups) d.drop(groups, this);
      this.drag = null;
      cx.notify();
    });
    cx.notify();
  }

  sortable(rows, groups, k) {
    // A worker may start or exit mid-drag. Never animate or commit against stale positions.
    if (this.drag && !this.drag.matches(rows)) this.drag = null;
    const spaces = rows.filter(r => !r.agent && r.group.id !== "pinned").length;
    for (const { el, group, agent, nested } of rows) {
      if (this.drag?.moved && !this.drag.landing) {
        if (this.drag.over) el.cursor_grabbing();
        else el.cursor_not_allowed();
        continue;
      }
      const movable = agent
        ? !nested && group.members.some(a => a.space === agent.space && a.address !== agent.address)
        : group.id !== "pinned" && spaces > 1;
      if (movable) el.cursor_grab().on_mouse_down("left", (e, cx) => {
        // During a spring two rows can share a hit area. Only pick up the top one.
        cx.stop_propagation();
        // A second press can arrive while the last drop is still settling.
        // Pick up the visible order immediately. Its old timer will do nothing.
        const last = this.drag;
        let current = rows;
        if (last?.landing) {
          last.drop(groups, this);
          current = last.preview().flatMap(b => rows.slice(b.first, b.first + b.count));
        }
        this.drag = new AgentDrag(group, agent, e, groups, current, ++this.drags);
        cx.notify();
      });
    }
    return this.drag ? this.drag.paint(rows, k) : rows.map(row => row.el);
  }

  render(cx) {
    if (this.notes) return this.notes.render();
    if (cx) this.notesStatus?.follow(cx);
    const t = theme(), k = look(t);
    if (props()?.sortMenu) return this.sortMenu(k);
    if (props()?.session) return this.drawDropdown(t);
    const collapsed = narrow(), sort = sortOf(), scoped = scopedOf();
    const everyone = agents();
    const all = terminals(), words = new Map(all.map((x) => [x.address, x.status]));
    // An agent with its own row also roots its own subtree.
    const listed = new Set(everyone.map((a) => a.address));
    const childrenByParent = new Map();
    for (const x of all) {
      if (!x.parent || x.state !== "live" || listed.has(x.address)) continue;
      let kids = childrenByParent.get(x.parent);
      if (!kids) { kids = []; childrenByParent.set(x.parent, kids); }
      kids.push(x);
    }
    const trees = new Map();
    const treeOf = (addr) => {
      let cached = trees.get(addr);
      if (!cached) { cached = this.tree(childrenByParent, addr); trees.set(addr, cached); }
      return cached;
    };
    const shown = focused()?.agent;
    const now = Date.now();
    // Track workers even while their parent is folded or outside the current filter.
    this.track(everyone.flatMap(a => [a, ...treeOf(a.address).map(s => s.t)]), now);
    this.hold(everyone);
    const styles = workerStyles();
    this.prune(all, styles);
    const projects = spaces(), here = projects.find((s) => s.active)?.id;
    const named = new Map(projects.flatMap(s => (s.tabs ?? []).filter(tab => tab.named).map(tab => [tab.id, tab.name])));
    const byAddress = new Map(all.map(t => [t.address, t]));
    const titleOf = a => {
      const term = byAddress.get(a.address);
      return conversationTitle(a, term, named.get(a.tab), this.sessions.titleOf(term));
    };
    if (collapsed) this.drag = null;
    let list = everyone;
    if (sort.id === "priority" && !this.drag) {
      const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...treeOf(a.address).map((s) => RANK[kidStatus(s.t)] ?? 0))]));
      const rankOf = a => urgency.get(a.address);
      list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    }
    const allGroups = this.groups(list);
    // Activity can change the priority order between a press and its release.
    if (this.drag || sort.id === "manual") manualOrder(allGroups, this.drag?.order);
    // Filter the display only. A drag in "This space only" must keep the other spaces in place.
    const groups = scoped ? allGroups.map(g => ({ ...g, members: g.members.filter(a => a.space === here) })).filter(g => g.members.length) : allGroups;
    const order = groups.flatMap((g) => g.members);
    const orderAddrs = order.map((a) => a.address);
    const orderKey = orderAddrs.join("\0");
    if (orderKey !== this.lastOrderKey) {
      this.lastOrderKey = orderKey;
      setAgentOrder(orderAddrs);
    }

    const colors = shared("tab.colors") ?? {}, fills = new Map();
    for (const group of Object.values(shared("tab.groups") ?? {})) {
      if (group.fill) for (const tab of group.tabs) fills.set(tab, group);
    }
    const withKids = (group, a) => {
      const subs = treeOf(a.address);
      const hue = tabHue(k, colors[a.tab], fills.get(a.tab));
      const row = { group, agent: a, el: this.row(a, subs, k, now, words, titleOf(a) || UNTITLED, hue) };
      return this.folded.has(a.address) ? [row] : [row, ...subs.map(s => ({ group, agent: a, nested: true, el: this.subRow(s, k, shown, now, styles) }))];
    };
    const rows = collapsed
      ? order.map((a) => this.railAgent(a, k, words, titleOf(a)))
      : this.sortable(groups.flatMap((group, i) => [
          { group, el: this.label(group, k, i === 0) },
          ...(this.folded.has(group.id) ? [] : group.members.flatMap(a => withKids(group, a))),
        ]), allGroups, k);
    // Nothing to list: still loading a machine's agents, none here, or none at all.
    const empty = order.length === 0 && !collapsed;
    const waiting = !everyone.length && machines().some((m) => m.layout === "loading");
    const nothing = waiting
      ? div().id("agents-loading").px(9).py(8).text_size(12).text_color(k.text_faint).child("Loading…")
      : emptyState(k, this.showEmptyArt, scoped && everyone.length ? "No agents in this space" : "No agents yet");

    const scroller = v_flex().id("ag-list").flex_1().min_h(0)
      .when(collapsed, el => el.overflow_y_scroll())
      .when(!collapsed, el => el.overflow_y_scrollbar().mode("always"))
      .on_size_change((size, cx) => {
        const width = Math.round(size.width);
        const showEmptyArt = size.height >= EMPTY_ART_MIN_HEIGHT;
        if (width === this.listWidth && showEmptyArt === this.showEmptyArt) return;
        this.listWidth = width;
        this.showEmptyArt = showEmptyArt;
        cx.notify();
      })
      .when(empty, (el) => el.child(nothing))
      .child(v_flex().id("ag-rows").relative().flex_none().gap(collapsed ? 6 : ROW_GAP)
        .when(collapsed, (el) => el.items_center())
        .when(!collapsed, (el) => el.pr(BAR)
          .on_hover((on, cx) => { if (!on) this.drag?.withdraw(cx); })
          .on_mouse_up("left", (e, cx) => this.endDrag(cx, e, allGroups)))
        .when(this.drag && !this.drag.landing, el => el
          .on_mouse_move((e, cx) => this.drag?.follow(e, cx))
          .on_scroll_wheel((e, cx) => this.drag?.scroll(e, cx)))
        .children(rows));

    // Scrollbar callbacks measure the scrolling content, even offscreen. Keep
    // the visible bounds and outside-release handling on a stationary parent.
    const viewport = collapsed ? scroller : v_flex().id("ag-viewport").flex_1().min_h(0).mt(1)
      .when(this.drag && !this.drag.viewport, el => el.on_mouse_move(e => {
        if (this.drag) this.drag.viewport = e.bounds;
      }))
      .on_mouse_up("left", (_e, cx) => this.endDrag(cx))
      .on_hover((on, cx) => { if (!on) this.endDrag(cx); })
      .child(scroller);

    return v_flex()
      .size_full()
      .min_h(0)
      .text_size(13)
      // On the rail, a short rule between the spaces' letters and the agents.
      .when(collapsed, (el) => el.child(h_flex().w_full().py(6).flex_none().justify_center()
        .child(div().id("agent-rail-rule").w(22).h(1).bg(k.border))))
      .when(!collapsed, (el) => el.child(this.header(k, sort, scoped)))
      .child(viewport);
  }
}
