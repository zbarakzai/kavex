// Terminals layout's draggable top bar: space picker, tabs, and window controls.
// The TerminalsLayout board: the space's chip, the tabs (the shown one on the card grey), the
// palette and new tab buttons, then the window's own where the system draws none.

import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, run, theme, home, openOverlay, window as win } from "herdr";
import { look, kx, agentLogo, iconButton, MONO } from "./look.js";
import { loader } from "./loader.js";

const H = (name) => `mods/workspace-chrome/icons/heroicons/${name}.svg`;
const DOTTED = new Set(["blocked", "done", "failed"]);

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

// The pane a tab's tab speaks for: the focused one, else its agent, else the first.
function lead(all, id) {
  const mine = all.filter((p) => p.tab === id);
  return mine.find((p) => p.focused) ?? mine.find((p) => p.program?.agent) ?? mine[0];
}

// The agent's round logo (a terminal glyph for anything else), and its status on it: a spinner
// round it while it works, else a dot at its corner for needs you, done or failed.
function glyph(k, p) {
  const g = p?.program, logo = Boolean(g?.agent && g.icon), box = logo ? 20 : 16;
  const dot = DOTTED.has(p?.status) ? k.status[p.status].dot : null;
  return div().relative().size(box).flex_none().flex().items_center().justify_center()
    .child(logo ? agentLogo(g, 20, k) : svg(kx("term")).size(16).flex_none().text_color(k.muted))
    .when(p?.status === "working", (el) => el.child(div().absolute().left(-3).top(-3).child(loader(k.agent_ring_arc_working, box + 6))))
    .when(Boolean(dot), (el) => el.child(div().absolute().right(-3).bottom(-3).size(8).rounded(4).bg(dot)));
}

// A control in the draggable bar: the press is its own, not the window's
// (a right press there would open the system's window menu).
function own(el) {
  return el.on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_mouse_down("right", (_e, cx) => cx.stop_propagation());
}

// The window's buttons, as the tab bar draws them: quiet at rest, close turns the system's red.
function windowButton(k, id, icon, command, label, close = false) {
  return own(div())
    .id(id)
    .size(26)
    .flex_none()
    .flex()
    .items_center()
    .justify_center()
    .rounded(8)
    .text_color(k.text_secondary)
    .cursor_pointer()
    .accessibility_label(label)
    .hover((s) => (close ? s.bg(k.window_close_hover).text_color(k.accent_foreground) : s.bg(k.card).text_color(k.foreground)))
    .on_click(() => run(command))
    .child(svg(`mods/workspace-chrome/icons/${icon}.svg`).size(16));
}

export default class TerminalsBar extends View {
  render() {
    const k = look(theme());
    const space = spaces().find((p) => p.active);
    if (!space) return div();
    const all = panes();
    const w = win() ?? {};

    const tab = (c) => {
      const p = lead(all, c.id);
      const where = folder(p?.cwd);
      return own(h_flex())
        .id(`tm-${c.id}`)
        .flex_shrink(1)
        .min_w(0)
        .max_w(260)
        .h(32)
        .pl(8)
        .pr(12)
        .gap(8)
        .items_center()
        .rounded(11)
        .cursor_pointer()
        .text_size(13)
        .when(c.active, (el) => el.bg(k.card).text_color(k.foreground))
        .when(!c.active, (el) => el.text_color(k.text_secondary).hover((s) => s.bg(k.hover).text_color(k.foreground)))
        .on_click(() => run("tab.select", { id: c.id }))
        .on_mouse_down("right", () =>
          openOverlay({ mod: "menu", kind: "popup", width: 220, props: { tab: "tab", target: { id: c.id, space: space.id } } }),
        )
        .child(glyph(k, p))
        .child(
          h_flex()
            .min_w(0)
            .gap(8)
            .items_center()
            .truncate()
            .child(div().flex_none().font_medium().child(c.name))
            .when(Boolean(where), (el) => el.child(div().min_w(0).truncate().font_family(MONO).text_size(11).text_color(k.muted).child(where))),
        );
    };

    return h_flex()
      .size_full()
      .px(10)
      .gap(6)
      .items_center()
      .text_color(k.foreground)
      // macOS: the window buttons sit here (the layout's traffic_lights).
      .when(w.platform === "macos" && w.titlebar === "none" && !w.fullscreen, (el) => el.pl(72))
      .child(
        own(h_flex())
          .id("tm-space")
          .flex_none()
          .h(30)
          .pl(6)
          .pr(12)
          .gap(8)
          .items_center()
          .rounded(15)
          .bg(k.card)
          .cursor_pointer()
          .text_size(13)
          .hover((s) => s.bg(k.pill))
          .on_click(() => openOverlay({ mod: "picker", kind: "popup", at: "top", offset: 40, width: 580, height: 0.8 }))
          .child(h_flex().size(20).flex_none().items_center().justify_center().rounded(7).bg(k.solid)
            .text_size(11).font_semibold().text_color(k.solid_foreground).child((space.name || "?").slice(0, 1).toUpperCase()))
          .child(div().max_w(160).truncate().font_medium().text_color(k.foreground).child(space.name))
          .child(svg(H("chevron-down")).size(12).flex_none().text_color(k.muted)),
      )
      .child(
        h_flex()
          .flex_1()
          .min_w(0)
          .pl(6)
          .gap(2)
          .items_center()
          .overflow_hidden()
          .children(space.tabs.map(tab)),
      )
      .child(own(iconButton(k, "tm-keys", kx("cmd"), { size: 28, label: "Command palette", onClick: () => run("app.palette") })))
      .child(own(iconButton(k, "tm-new", H("plus"), { size: 28, label: "New tab", onClick: () => run("tab.new", { space: space.id }) })))
      .when(Boolean(w.buttons), (el) =>
        el.child(
          h_flex()
            .flex_none()
            .ml(6)
            .gap(4)
            .items_center()
            .child(windowButton(k, "tm-min", "win-minimize", "window.minimize", "Minimize"))
            .child(windowButton(k, "tm-max", w.maximized ? "win-restore" : "win-maximize", "window.maximize", w.maximized ? "Restore" : "Maximize"))
            .child(windowButton(k, "tm-close", "win-close", "window.close", "Close", true)),
        ),
      );
  }
}
