// Agents under a label per space, which folds to a count; sub-agents hang off a rail under their
// parent, and a parent takes its most urgent sub-agent's place. By priority, what needs you comes
// first, and its space with it; grouped by space, the spaces keep their order. The menu can also limit the list
// to this space. A viewed done agent stays where done sits until left.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { agents, terminals, focused, spaces, machines, run, theme, shared, setShared, setAgentOrder, openOverlay, closeOverlay, props, layout } from "herdr";
import { look, duration, sectionLabel, agentLogo, agentRing, spinner, statusPill, iconButton, menuItem, menuCaption, menuSeparator, kx, MONO } from "./look.js";
import { tooltip, railTooltip } from "./tooltip.js";
import { fitRow } from "./fit.js";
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
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// The scrollbar's lane (gpui-kit's 16 px track) at the list's right edge. The rows always stop
// short of it, so the bar never covers their percent, time and status; the narrow rail keeps the whole width.
const BAR = 16;

const RANK = { failed: 4, blocked: 4, done: 3, working: 2, idle: 1 };
// "Needs you" and "Failed" are always spelled out; any other state is a dot until it's clicked.
const LOUD = new Set(["blocked", "failed"]);
// The rail's agent: a 26 px coin in a 32 px slot, whose ring (the orbit) clears the coin by 2 px.
const RAIL_SLOT = 32, RAIL_COIN = 26, RAIL_GLYPH = 16;
const RAIL_ICONS = "mods/workspace-chrome/icons";
const RAIL_TRACK = `${RAIL_ICONS}/ring/track.svg`, RAIL_TERMINAL = `${RAIL_ICONS}/terminal.svg`;
// From here a context is nearly full: its percent turns amber.
const HIGH = 80;
// How a clicked status dot opens into its word, and closes again.
const SAY = { duration: 180, easing: "ease-out" };
// The sub-agent rail: 17 px in under the parent's logo, each level below one logo further, and
// the rows 12 px past it.
const RAIL = 17, LEVEL = 26, HANG = 12;
const ICON = (name) => `mods/workspace-chrome/icons/${name}.svg`;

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
];
const sortOf = () => SORTS.find((s) => s.id === shared("agents.sort")) ?? SORTS[0];
// Padding, caption, sort rows, separator, and the space filter.
const SORT_HEIGHT = 2 * 6 + 26 + SORTS.length * 30 + 11 + 30;
const SCOPE = "agents.scope";
const scopedOf = () => shared(SCOPE) === "space";

// A status word's width at 12 px medium, so its pill can slide open to it.
const LETTER = { narrow: 3.6, wide: 10, other: 6.7 };
const wordWidth = (word) => Math.ceil([...word].reduce((w, c) => w + (/[iljtfrI]/.test(c) ? LETTER.narrow : /[mwMW]/.test(c) ? LETTER.wide : LETTER.other), 0)) + 2;

export default class Agents extends View {
  init(_props, cx) {
    if (props()?.notes) {
      this.notes = new TerminalNotes(props(), cx);
      return;
    }
    if (props()?.sortMenu) return;
    if (props()?.session) return this.initDropdown(cx);
    this.folded = new Set();
    this.said = new Set(); // agents whose status dot is open to its word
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

  // The context in mono, muted, amber from 80%. An agent yet to report has a dash, in the time's text.
  percent(k, context) {
    if (typeof context !== "number") return this.time(k, context);
    return div().flex_none().font_family(MONO).text_size(11).text_color(context >= HIGH ? k.status.blocked.fg : k.muted).child(`${context}%`);
  }

  time(k, text) {
    return div().flex_none().text_size(12).text_color(k.muted).child(text);
  }

  // The logo in its working ring, which spins while the agent works. `none` has nothing true to
  // say, so then the logo is part of the row, as for an agent with no numbers; otherwise it opens
  // the session's dropdown. A sub-agent with no logo of its own gets a "›".
  logo(a, k, working, sub = false) {
    const glyph = sub && !a.program?.icon
      ? h_flex().size(18).flex_none().items_center().justify_center().rounded(9).bg(k.pill).text_size(11).text_color(k.text_secondary).child("›")
      : agentLogo(a.program, 18, k);
    return div()
      .id(`logo-${a.address}`)
      .flex_none()
      .when(hasSession(a) && this.sessions.shown(a.address).state !== "none", (el) => el.cursor_pointer().on_click((_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "agents", kind: "popup", width: 300, height: 200, props: { session: a.address, first: this.sessions.shown(a.address) } });
      }))
      .child(agentRing(k, glyph, { working, size: 26 }));
  }

  // Needs you and Failed are spelled out. Any other state is a dot; a click opens it into its word
  // ("Idle", "Working") and a second one closes it.
  status(k, id, status) {
    if (LOUD.has(status)) return statusPill(k, status);
    const s = k.status[status] ?? k.status.idle, open = this.said.has(id);
    return h_flex()
      .id(`status-${id}`)
      .h(20)
      .pl(open ? 6 : 4)
      .pr(open ? 8 : 4)
      .flex_none()
      .items_center()
      .rounded(10)
      .cursor_pointer()
      .when(open, (el) => el.bg(k.pill))
      .accessibility_label(`Status: ${s.word}`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        open ? this.said.delete(id) : this.said.add(id);
        cx.notify();
      })
      .child(div().size(6).flex_none().rounded(3).bg(s.dot))
      .child(h_flex().id(`status-${id}-word`).h_full().flex_none().items_center().overflow_hidden()
        .w(open ? wordWidth(s.word) + 6 : 0).opacity(open ? 1 : 0).transition("width", SAY).transition("opacity", SAY)
        .child(div().ml(6).flex_none().whitespace_nowrap().text_size(12).font_medium().text_color(k.text_secondary).child(s.word)));
  }

  // On a hovered row, in place of the time and the status.
  pin(a, k) {
    const pinned = this.pins.includes(a.address);
    return h_flex()
      .id(`pin-${a.address}`)
      .h(20)
      .px(8)
      .gap(4)
      .flex_none()
      .items_center()
      .rounded(10)
      .bg(k.pill)
      .text_size(11)
      .text_color(k.text_secondary)
      .cursor_pointer()
      .hover((s) => s.text_color(k.foreground))
      .accessibility_label(pinned ? "Unpin" : "Pin to the top")
      .on_click((_e, cx) => {
        cx.stop_propagation();
        this.setPins(pinned ? this.pins.filter((p) => p !== a.address) : [...this.pins, a.address]);
        // The row moves away from under the pointer, and no hover-out comes.
        this.hovered = null;
        cx.notify();
      })
      .child(svg(ICON(pinned ? "unpin" : "pin")).size(16).flex_none())
      .child(pinned ? "Unpin" : "Pin");
  }

  // How many sub-agents, opening and closing their list. Closed, it takes the color of one that
  // needs you or failed.
  count(a, subs, k) {
    const open = !this.folded.has(a.address);
    const loud = subs.map((s) => kidStatus(s.t)).find((s) => LOUD.has(s));
    return h_flex()
      .id(`fold-${a.address}`)
      .h(18)
      .ml(-2)
      .pl(6)
      .pr(4)
      .gap(2)
      .flex_none()
      .items_center()
      .rounded(9)
      .bg(k.card)
      .text_size(11)
      .text_color(!open && loud ? k.status[loud].fg : k.text_secondary)
      .cursor_pointer()
      .hover((s) => s.text_color(k.foreground))
      .accessibility_label(`${subs.length} sub-agents`)
      .on_click((_e, cx) => {
        cx.stop_propagation();
        open ? this.folded.add(a.address) : this.folded.delete(a.address);
        cx.notify();
      })
      .child(String(subs.length))
      .child(svg(ICON(`chevron-${open ? "down" : "right"}`)).size(12).flex_none());
  }

  // Stamps agents whose state changed. Done and idle count as one: looking at a
  // finished agent turns done into idle, and looking isn't the agent doing anything.
  track(list, now) {
    let dirty = false;
    for (const a of list) {
      const s = a.status === "done" ? "idle" : a.status;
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

  // Drops pins of agents that ended. Only for machines the list has heard from:
  // right after a start, or while a machine connects, its agents aren't listed yet.
  prunePins(all) {
    const machine = (addr) => (addr.includes("/") ? addr.split("/")[0] : "");
    const heard = new Set(all.map((k) => machine(k.address)));
    const live = new Set(all.filter((k) => k.state === "live").map((k) => k.address));
    const kept = this.pins.filter((p) => !heard.has(machine(p)) || live.has(p));
    if (kept.length !== this.pins.length) this.setPins(kept);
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
      .h(24)
      .px(9)
      .gap(6)
      .flex_none()
      .items_center()
      .rounded(8)
      .when(!first, (el) => el.mt(7))
      .text_size(12)
      .text_color(k.muted)
      .cursor_pointer()
      .hover((s) => s.text_color(k.foreground))
      .on_click((_e, cx) => {
        open ? this.folded.add(g.id) : this.folded.delete(g.id);
        cx.notify();
      })
      .child(div().min_w(0).truncate().child(g.label))
      .child(div().flex_1())
      .when(!open, (el) => el.child(div().flex_none().text_color(loud ? k.status.blocked.fg : k.muted).child(String(g.members.length))));
  }

  // icon in its ring · name and number · sub-agent count · context % · time · status.
  row(a, subs, k, now, words) {
    // An agent on another machine (`vps/t7`) says which.
    const machine = a.address.includes("/") ? a.address.split("/")[0] : null;
    const status = failed(a, words), context = this.sessions.contextOf(a.address);
    const hovered = this.hovered === a.address, when = this.since(a), loud = LOUD.has(status);
    const name = a.program?.name || a.tab_name || "Agent", word = (k.status[status] ?? k.status.idle).word;
    const fit = fitRow(this.rowWidth(), {
      name, number: a.tab_index, machine, kids: subs.length,
      percent: context === null ? null : typeof context === "number" ? `${context}%` : context,
      time: when ? duration(now - when) : null, loud: loud ? word : null, open: !loud && this.said.has(a.address) ? word : null,
      hovered, pin: this.pins.includes(a.address) ? "Unpin" : "Pin",
    });
    const strong = a.focused || status === "working" || loud;
    return h_flex()
      .id(`ag-${a.address}`)
      .h(30)
      .pl(5)
      .pr(6)
      .gap(8)
      .flex_none()
      .items_center()
      .rounded(9)
      .overflow_hidden()
      .when(a.focused, (el) => el.bg(k.selected))
      .when(!a.focused, (el) => el.hover((s) => s.bg(k.hover)))
      .cursor_pointer()
      .on_hover((on, cx) => {
        if (on) this.hovered = a.address;
        else if (this.hovered === a.address) this.hovered = null;
        cx.notify();
      })
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .child(this.logo(a, k, status === "working"))
      // The name gives way last, after the percent and the time; its number never covers what follows.
      .child(h_flex().flex_1().min_w(0).gap(8).items_center()
        .child(h_flex().min_w(0).gap(4).items_center()
          .child(div().min_w(0).truncate().text_color(strong ? k.foreground : k.text_secondary).child(name))
          .child(div().flex_none().text_color(k.muted).child(String(a.tab_index)))
          .when(Boolean(machine), (el) => el.child(div().min_w(0).truncate().text_size(11).text_color(k.muted).child(machine))))
        .when(subs.length > 0, (el) => el.child(this.count(a, subs, k))))
      .when(fit.percent, (el) => el.child(this.percent(k, context)))
      .when(hovered, (el) => el.child(this.pin(a, k)))
      .when(!hovered && fit.time, (el) => el.child(this.time(k, duration(now - when))))
      .when(!hovered, (el) => el.child(this.status(k, a.address, status)));
  }

  // A sub-agent: the row without a number or time, hanging off its parent's rail by an 11 px tick.
  subRow(s, k, shown) {
    const t = s.t, status = kidStatus(t), on = t.address === shown, loud = LOUD.has(status);
    const x = RAIL + (s.lines.length - 1) * LEVEL, top = s.first ? -4 : -1;
    const context = this.sessions.contextOf(t.address), word = (k.status[status] ?? k.status.idle).word;
    const name = t.name || t.template || t.program?.name || t.address;
    const fit = fitRow(this.rowWidth() - x - HANG, {
      name, number: null, machine: null, kids: 0,
      percent: context === null ? null : typeof context === "number" ? `${context}%` : context,
      time: null, loud: loud ? word : null, open: !loud && this.said.has(t.address) ? word : null, hovered: false,
    });
    // The rails of ancestors that carry on below, then its own: down to its tick if it's the last.
    const rails = s.lines.slice(0, -1).flatMap((l, i) => (l === "│" ? [div().absolute().left(RAIL + i * LEVEL).top(-1).bottom(0).w(1).bg(k.rail)] : []));
    const own = div().absolute().left(x).top(top).w(1).bg(k.rail);
    return h_flex()
      .id(`sub-${t.address}`)
      .relative()
      .h(30)
      .pl(x + HANG)
      .flex_none()
      .cursor_pointer()
      .on_click(() => this.peek(t.address))
      .children(rails)
      .child(s.lines.at(-1) === "└" ? own.h(15 - top) : own.bottom(0))
      .child(div().absolute().left(x).top(15).w(11).h(1).bg(k.rail))
      .child(h_flex().flex_1().min_w(0).h_full().pl(2).pr(6).gap(8).items_center().rounded(9)
        .when(on, (el) => el.bg(k.selected))
        .when(!on, (el) => el.hover((st) => st.bg(k.hover)))
        .child(this.logo(t, k, status === "working", true))
        .child(div().flex_1().min_w(0).truncate().text_color(on || status === "working" || loud ? k.foreground : k.text_secondary).child(name))
        .when(fit.percent, (el) => el.child(this.percent(k, context)))
        .child(this.status(k, t.address, status)));
  }

  // The rail's agent: a round coin with its logo, every one the same size. Around it, an orbit
  // 2 px out says how it is: a quiet full ring for the shown agent, the working spinner while it
  // works. The shown one's coin steps a tone off the rail, as
  // the shown space's tile does, never the solid white or black. A dot at the corner when it needs
  // you or failed.
  railAgent(a, k, words) {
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
      .accessibility_label(label).cursor_pointer()
      .on_click(() => run("pane.focus", { pane: a.pane }))
      .when(on && !working, (el) => el.child(svg(RAIL_TRACK).size(RAIL_SLOT).absolute().top(0).left(0).text_color(k.text_faint)))
      .when(working, (el) => el.child(spinner(k, RAIL_SLOT).absolute().top(0).left(0)))
      .child(coin)
      .when(LOUD.has(status), (el) => el.child(div().absolute().right(0).bottom(0).size(10).rounded(5).border_2().border_color(k.canvas).bg(k.status[status].dot)));
    return railTooltip(`agent-${a.address}`, label, button, k);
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
    this.track(everyone, now);
    this.hold(everyone);
    this.prunePins(all);
    const here = spaces().find((s) => s.active)?.id;
    let list = scoped ? everyone.filter((a) => a.space === here) : everyone;
    const urgency = new Map(list.map((a) => [a.address, Math.max(this.rank(a), ...treeOf(a.address).map((s) => RANK[kidStatus(s.t)] ?? 0))]));
    const rankOf = (a) => urgency.get(a.address);
    if (sort.id === "priority") list = [...list].sort((x, y) => rankOf(y) - rankOf(x) || this.since(y) - this.since(x) || y.seq - x.seq);
    const groups = this.groups(list);
    const order = groups.flatMap((g) => g.members);
    const orderAddrs = order.map((a) => a.address);
    const orderKey = orderAddrs.join("\0");
    if (orderKey !== this.lastOrderKey) {
      this.lastOrderKey = orderKey;
      setAgentOrder(orderAddrs);
    }

    const withKids = (a) => {
      const subs = treeOf(a.address);
      const r = this.row(a, subs, k, now, words);
      return this.folded.has(a.address) ? [r] : [r, ...subs.map((s) => this.subRow(s, k, shown))];
    };
    const rows = collapsed
      ? order.map((a) => this.railAgent(a, k, words))
      : groups.flatMap((g, i) => [this.label(g, k, i === 0), ...(this.folded.has(g.id) ? [] : g.members.flatMap(withKids))]);
    // Nothing to list: still loading a machine's agents, none here, or none at all.
    const empty = order.length === 0 && !collapsed;
    const waiting = !everyone.length && machines().some((m) => m.layout === "loading");
    const nothing = waiting
      ? div().id("agents-loading").px(9).py(8).text_size(12).text_color(k.text_faint).child("Loading…")
      : emptyState(k, this.showEmptyArt, scoped && everyone.length ? "No agents in this space" : "No agents yet");

    return v_flex()
      .size_full()
      .min_h(0)
      .text_size(13)
      // On the rail, a short rule between the spaces' letters and the agents.
      .when(collapsed, (el) => el.child(h_flex().w_full().py(6).flex_none().justify_center()
        .child(div().id("agent-rail-rule").w(22).h(1).bg(k.border))))
      .when(!collapsed, (el) => el.child(this.header(k, sort, scoped)))
      .child(v_flex().id("ag-list").flex_1().min_h(0)
        .when(collapsed, (el) => el.overflow_y_scroll())
        .when(!collapsed, (el) => el.mt(1).overflow_y_scrollbar().mode("always"))
        .on_size_change((size, cx) => {
          const width = Math.round(size.width);
          const showEmptyArt = size.height >= EMPTY_ART_MIN_HEIGHT;
          if (width === this.listWidth && showEmptyArt === this.showEmptyArt) return;
          this.listWidth = width;
          this.showEmptyArt = showEmptyArt;
          cx.notify();
        })
        .when(empty, (el) => el.child(nothing))
        .child(v_flex().id("ag-rows").flex_none().gap(collapsed ? 6 : 1)
          .when(collapsed, (el) => el.items_center())
          .when(!collapsed, (el) => el.pr(BAR))
          .children(rows)));
  }
}
