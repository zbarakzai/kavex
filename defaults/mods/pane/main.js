// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "pane" } } } }
// Shows the program's icon (the app's program table), the agent's name or
// the terminal's title, the folder, and the agent's status; buttons split, zoom and close
// this pane. Props from the app: { pane, terminal }. Click: focus the pane.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { loader } from "./loader.js";
import { look, kx, agentLogo, iconButton, MONO } from "./look.js";
import { panes, props, run, theme, home } from "herdr";

// An agent's round logo; another program's own icon; else the terminal glyph. 16 px.
function icon(p, k) {
  if (p?.agent && p.icon) return agentLogo(p, 16, k);
  if (!p?.icon) return svg("mods/workspace-chrome/icons/terminal.svg").size(16).flex_none().text_color(k.muted);
  return p.tint ? svg(p.icon).size(16).flex_none().text_color(k.muted) : image(p.icon).w(16).h(16).flex_none();
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

// "Needs you", spelled out: an 18 px amber pill with its dot.
const needsYou = (k) => h_flex().h(18).px(8).gap(5).flex_none().items_center().rounded(9)
  .bg(k.status.blocked.bg).text_color(k.status.blocked.fg).text_size(11).font_semibold()
  .child(div().size(5).flex_none().rounded(3).bg(k.status.blocked.dot))
  .child(k.status.blocked.word);

export default class Pane extends View {
  init() { this.hovered = false; }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(k, id, path, label, command, args) {
    return iconButton(k, id, path, {
      size: 24, label,
      onClick: (_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      },
    });
  }

  render(cx) {
    const k = look(theme());
    const p = this.me();
    if (!p) return div();
    const name = ((p.program?.agent || p.program?.shell) && p.program.name) || p.title || p.program?.name || "shell";
    const st = p.status;
    const pane = p.pane;
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .pl(10)
      .pr(5)
      .gap(8)
      .items_center()
      .text_size(13)
      .on_hover((hovered, cx) => { this.hovered = hovered; cx.notify(); })
      .on_click(() => run("pane.focus", { pane }))
      .child(icon(p.program, k))
      .child(div().flex_none().truncate().max_w(260).font_medium().text_color(k.foreground).child(name))
      .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(k.muted).child(folder(p.cwd)))
      .when(Boolean(p.zoomed), (el) => el.child(div().flex_none().px(7).py(1).rounded(8).bg(k.pill).text_size(11).text_color(k.muted).child("zoomed")))
      .when(st === "working", (el) => el.child(loader(k.agent_ring_arc_working, 12, k.agent_ring_track)))
      .when(st === "blocked", (el) => el.child(needsYou(k)))
      .when(st === "done", (el) => el.child(div().size(6).flex_none().rounded(3).bg(k.status.done.dot)))
      .when(this.hovered, (el) => el.child(h_flex().flex_none().gap(1).items_center()
        .child(this.button(k, `ph-r-${pane}`, kx("splitr"), "Split right", "pane.split", { direction: "right", pane }))
        .child(this.button(k, `ph-d-${pane}`, kx("splitd"), "Split down", "pane.split", { direction: "down", pane }))
        .child(p.zoomed
          ? this.button(k, `ph-z-${pane}`, "mods/workspace-chrome/icons/heroicons/arrows-pointing-in.svg", "Unzoom", "pane.zoom", { pane })
          : this.button(k, `ph-z-${pane}`, kx("zoom"), "Zoom", "pane.zoom", { pane }))
        .child(this.button(k, `ph-x-${pane}`, "mods/workspace-chrome/icons/heroicons/x-mark.svg", "Close pane", "pane.close", { pane }))));
  }
}
