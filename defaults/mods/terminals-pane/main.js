// Terminals pane header; props: { pane, terminal }.
// The TerminalsLayout board: the program's icon, the title and its folder, then split, zoom
// and close, always shown.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, props, run, home, theme } from "herdr";
import { look, kx, agentLogo, iconButton, MONO } from "./look.js";

const H = (name) => `mods/workspace-chrome/icons/heroicons/${name}.svg`;

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

// An agent's round logo; another program's own icon; else the terminal glyph. 16 px.
function icon(g, k) {
  if (g?.agent && g.icon) return agentLogo(g, 16, k);
  if (!g?.icon) return svg(kx("term")).size(16).flex_none().text_color(k.muted);
  return g.tint ? svg(g.icon).size(16).flex_none().text_color(k.muted) : image(g.icon).w(16).h(16).flex_none();
}

export default class TerminalsPane extends View {
  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(k, id, path, label, command, args) {
    return iconButton(k, id, path, {
      size: 26,
      label,
      onClick: (_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      },
    }).rounded(8);
  }

  render() {
    const p = this.me();
    if (!p) return div();
    const k = look(theme());
    const pane = p.pane;
    const where = folder(p.cwd);
    // Shells often put the folder in their title already.
    const title = p.title || "shell";
    const dir = where && !title.includes(where) && !/^[~/]/.test(title) ? where : "";
    return h_flex()
      .id(`tm-head-${pane}`)
      .size_full()
      .pl(12)
      .pr(6)
      .gap(8)
      .items_center()
      .text_size(13)
      .on_click(() => run("pane.focus", { pane }))
      .child(icon(p.program, k))
      .child(div().flex_none().max_w(320).truncate().font_medium().text_color(k.foreground).child(title))
      .child(div().flex_1().min_w(0).truncate().font_family(MONO).text_size(11).text_color(k.muted).child(dir))
      .child(this.button(k, `th-r-${pane}`, kx("splitr"), "Split right", "pane.split", { direction: "right", pane }))
      .child(this.button(k, `th-d-${pane}`, kx("splitd"), "Split down", "pane.split", { direction: "down", pane }))
      .child(this.button(k, `th-z-${pane}`, p.zoomed ? H("arrows-pointing-in") : kx("zoom"), p.zoomed ? "Unzoom" : "Zoom", "pane.zoom", { pane }))
      .child(this.button(k, `th-x-${pane}`, H("x-mark"), "Close pane", "pane.close", { pane }));
  }
}
