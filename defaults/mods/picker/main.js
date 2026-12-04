// Go to a tab. Drops from the Terminals layout's space chip (popup, at: "top"). Spaces with
// something that needs you come first, quiet spaces (no agent running)
// fold into "earlier". Type to filter, ↑/↓ and Enter to go, ctrl+d to close
// a tab, Esc to leave. Last rows: new work (a tab here, a space on this
// computer or on each connected machine).

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { agents, spaces, terminals, run, hc, theme, props, closeOverlay } from "herdr";
import { agentLogo, badge, inputFrame, keyHint, look, MONO, spinner } from "./look.js";

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;

// Heights the list's room is worked out from (the board's: rows 32 in 6 px cards, 1 px apart).
const GAP = 8;
const ROW = 32;
const NEW = 30;
const EARLIER = 24;
const CARD_EDGE = 6;
const MOST = 440;

// One card per space, one for new work, with the fold for quiet spaces between them.
function cardsOf(rows) {
  const cards = [];
  for (const r of rows) {
    if (r.kind === "head" || r.kind === "earlier" || r.kind === "new") cards.push([r]);
    else cards.at(-1).push(r);
  }
  return cards;
}

const rowHeight = (r) => (r.kind === "new" || r.kind === "space" ? NEW : ROW);
const cardHeight = (card) => (card[0].kind === "earlier" ? EARLIER
  : CARD_EDGE * 2 + card.reduce((sum, r) => sum + rowHeight(r), 0) + card.length - 1);

// The tab's status as the pane header shows it; working turns its spinner in place of the dot.
function status(k, name) {
  if (name !== "working") return badge(k, name);
  const s = k.status.working;
  return h_flex().h(18).px(7).gap(5).flex_none().items_center().rounded(9).bg(s.bg).text_color(s.fg)
    .font_family(MONO).text_size(10).font_medium()
    .child(spinner(k, 9, s.fg))
    .child(s.label);
}

export default class Picker extends View {
  init(_props, cx) {
    this.filter = "";
    this.input = InputState.new({ placeholder: "Go to a tab, space or agent…" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); this.at = 0; cx.notify(); });
    this.input.on("submit", () => this.go(this.rows().filter(r => r.kind === "ctx" || r.kind === "new" || r.kind === "space")[this.at]));
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.at = null;
    this.showEarlier = false;
    this.machines = [];
    this.handle = cx.focus_handle();
    cx.spawn(async (cx) => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) this.machines = (JSON.parse(r.stdout).machines ?? []).filter((m) => m.state === "connected" && !m.temporary).map((m) => m.name);
      } catch {}
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  rows() {
    const f = this.filter.toLowerCase();
    const all = agents();
    const live = terminals().filter((x) => x.state === "live");
    const teamOf = (addrs) => {
      let n = 0;
      const walk = (a) => live.filter((x) => x.parent === a).forEach((k) => (n++, walk(k.address)));
      addrs.forEach(walk);
      return n;
    };
    const groups = spaces().map((w) => {
      const ctxs = w.tabs
        .map((ctx) => {
          const mine = all.filter((a) => a.tab === ctx.id);
          return { w, ctx, mine, team: teamOf(mine.map((a) => a.address)) };
        })
        .filter((c) => !f || [w.name, c.ctx.name, ...c.mine.map((a) => a.program?.name ?? "")].join(" ").toLowerCase().includes(f));
      return { w, ctxs };
    });
    const busy = groups.filter((p) => p.w.status && p.ctxs.length);
    const quiet = groups.filter((p) => !p.w.status && p.ctxs.length);
    busy.sort((a, b) => (b.w.status === "blocked") - (a.w.status === "blocked"));
    const out = [];
    const add = (p) => {
      out.push({ kind: "head", w: p.w });
      for (const c of p.ctxs) out.push({ kind: "ctx", ...c });
    };
    busy.forEach(add);
    if (quiet.length) {
      out.push({ kind: "earlier", count: quiet.length });
      if (this.showEarlier || f) quiet.forEach(add);
    }
    out.push({ kind: "new" });
    out.push({ kind: "space", machine: null });
    for (const m of this.machines) out.push({ kind: "space", machine: m });
    return out;
  }

  go(r) {
    if (!r) return;
    this.close();
    if (r.kind === "ctx") run("tab.select", { id: r.ctx.id });
    else if (r.kind === "new") run("tab.new");
    else if (r.kind === "space") run("space.new", r.machine ? { machine: r.machine } : {});
  }

  render() {
    const k = look(theme());
    const rows = this.rows();
    const pickable = rows.filter((r) => r.kind === "ctx" || r.kind === "new" || r.kind === "space");
    // Opens on where you are.
    if (this.at === null) this.at = Math.max(0, pickable.findIndex((r) => r.kind === "ctx" && r.w.active && r.ctx.active));
    this.at = Math.min(this.at, pickable.length - 1);
    const sel = pickable[this.at];

    // A row you can go to: the pill grey when it's the one Enter takes, a lighter shade under the pointer.
    const picks = (el, r) => el.h(rowHeight(r)).px(10).gap(10).flex_none().items_center().rounded(9).cursor_pointer()
      .when(r === sel, (row) => row.bg(k.pill))
      .when(r !== sel, (row) => row.hover((s) => s.bg(k.hover)))
      .on_click(() => this.go(r));

    const row = (r) => {
      if (r.kind === "head") {
        return h_flex().h(ROW).px(10).gap(10).flex_none().items_center()
          .child(h_flex().size(20).flex_none().rounded(7).items_center().justify_center().text_size(11).font_semibold()
            .bg(r.w.active ? k.solid : k.pill).text_color(r.w.active ? k.solid_foreground : k.text_secondary)
            .child([...r.w.name][0]?.toUpperCase() ?? "?"))
          .child(div().flex_none().max_w(280).truncate().font_semibold().text_color(k.foreground).child(r.w.name))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(k.muted).child(r.w.machine ?? "This computer"));
      }
      if (r.kind === "new" || r.kind === "space") {
        const label = r.kind === "new" ? "New tab" : r.machine ? `New space on ${r.machine}` : "New space";
        return picks(h_flex().id(r.kind === "new" ? "pk-new" : `pk-space-${r.machine ?? "here"}`), r)
          .child(svg(I(r.machine ? "heroicons/server-stack" : "heroicons/plus")).size(16).flex_none().text_color(k.text_secondary))
          .child(div().flex_1().min_w(0).truncate().text_color(k.foreground).child(label));
      }
      const others = Math.max(0, r.mine.length - 1) + r.team, here = r.w.active && r.ctx.active;
      const program = r.mine[0]?.program;
      return picks(h_flex().id(`pk-${r.ctx.id}`), r)
        .child(program ? agentLogo(program, 20, k)
          : h_flex().size(20).flex_none().items_center().justify_center().text_color(k.muted).child(svg(I("terminal")).size(16)))
        .child(div().flex_1().min_w(0).truncate().text_color(k.foreground).when(here, (d) => d.font_medium()).child(r.ctx.name))
        .when(others > 0, (el) => el.child(div().flex_none().text_size(12).text_color(k.muted).child(`+${others}`)))
        .when(Boolean(r.ctx.status), (el) => el.child(status(k, r.ctx.status)));
    };

    const card = (rows) => {
      const [first] = rows;
      if (first.kind === "earlier") {
        return h_flex().id("pk-earlier").h(EARLIER).px(12).gap(6).flex_none().items_center().text_size(12).font_medium().text_color(k.muted).cursor_pointer()
          .hover((s) => s.text_color(k.foreground))
          .on_click((_e, cx) => {
            this.showEarlier = !this.showEarlier;
            cx.notify();
          })
          .child(`Earlier · ${first.count} quiet space${first.count > 1 ? "s" : ""}`)
          .child(svg(`mods/workspace-chrome/icons/chevron-${this.showEarlier ? "down" : "right"}.svg`).size(12).flex_none());
      }
      return v_flex().flex_none().p(CARD_EDGE).gap(1).rounded(14).bg(k.card).children(rows.map(row));
    };

    const cards = cardsOf(rows);
    const tall = cards.reduce((sum, c) => sum + cardHeight(c), GAP * (cards.length - 1));

    return v_flex()
      .id("picker")
      .track_focus(this.handle)
      .w_full()
      .min_h(0)
      .p(10)
      .gap(GAP)
      .text_size(13)
      .text_color(k.foreground)
      .on_key_down((e, cx) => {
        const key = e.key;
        if (key === "escape") return this.close();
        if (key === "down") this.at = (this.at + 1) % pickable.length;
        else if (key === "up") this.at = (this.at + pickable.length - 1) % pickable.length;
        else if (key === "d" && e.modifiers.control) {
          if (sel?.kind === "ctx") {
            this.close();
            run("tab.close", { id: sel.ctx.id });
          }
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(inputFrame(k, { focused: true }).h(40).px(12).flex_none()
        .child(svg(I("heroicons/magnifying-glass")).size(16).flex_none().text_color(k.muted))
        .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(k.foreground)))
      .child(v_flex().h(Math.min(MOST, tall)).min_h(0).flex_shrink(1).gap(GAP).overflow_y_scrollbar().children(cards.map(card)))
      .child(h_flex().flex_none().px(6).pt(4).gap(14).items_center()
        .child(keyHint(k, "↑↓", "Move"))
        .child(keyHint(k, "Enter", "Go"))
        .child(keyHint(k, ["Ctrl", "D"], "Close tab"))
        .child(div().flex_1())
        .child(keyHint(k, "Esc", "Leave")));
  }
}
