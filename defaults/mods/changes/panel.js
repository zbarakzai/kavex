// The side panel's header. Files and Changes each keep a copy; scripts/look.test.ts keeps them equal.

import { div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { layout, run } from "herdr";
import { iconButton } from "./look.js";

const find = (node, id) => (node?.id === id ? node : (node?.children ?? []).reduce((hit, child) => hit ?? find(child, id), null));

const PANEL_WIDE = 680, PANEL_FULL = 1200;
const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;

// The title, then `extra` beside it (Changes' scope pill), then expand and close while docked.
// The board's padding 9 10 6 18 around 28 px buttons: 43 px tall. Expand uses the panes' zoom glyph.
export function panelHeader(k, active, extra = null) {
  const root = layout(), panel = find(root, "panel"), docked = Boolean(find(panel, active));
  const label = active === "changes" ? "Changes" : "Files";
  const panelMax = panel?.max ?? PANEL_FULL;
  const full = (panel?.size?.px ?? 0) >= panelMax - 40;
  const stop = (_e, cx) => cx.stop_propagation();
  const button = (id, name, icon, click) => iconButton(k, id, I(icon), { size: 28, label: name, onClick: click }).on_mouse_down("left", stop);
  return h_flex().h(43).flex_none().pt(9).pb(6).pl(18).pr(10).gap(2).items_center()
    .child(div().flex_none().mr(10).text_size(14).font_semibold().text_color(k.foreground).child(label))
    .when(Boolean(extra), (el) => el.child(extra))
    .child(div().flex_1().min_w(0))
    .when(docked, (el) => el
      .child(button("panel-expand", full ? "Shrink panel" : "Expand panel", full ? "heroicons/arrows-pointing-in" : "kx/zoom",
        () => run("layout.resize", { id: "panel", px: full ? PANEL_WIDE : panelMax })))
      .child(button(`panel-close-${active}`, `Close ${label}`, "heroicons/x-mark", () => run("layout.hide", { id: "panel" }))));
}
