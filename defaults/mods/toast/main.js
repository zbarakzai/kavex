// The frame owns dismissal. The rest of the card is a single click target,
// including the action label, so a click can only run the action once.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, theme } from "herdr";
import { kx, look } from "./look.js";

function status(k, p) {
  if (p.action?.name === "agent.focus") {
    return p.level === "error" ? [kx("bell"), k.status.blocked] : [kx("check"), k.status.done];
  }
  switch (p.level) {
    case "success": return [kx("check"), k.status.done];
    case "warning": return [kx("warn"), k.status.blocked];
    case "error": return [kx("warn"), k.status.failed];
    default: return [kx("info"), { bg: k.accent_text_soft, fg: k.accent_text }];
  }
}

function actionLabel(p) {
  if (p.details) return "Copy details";
  switch (p.action?.name) {
    case "agent.focus": return "View agent";
    case "app.settings": return p.action.args?.section === "updates" ? "Open Updates" : "Open Settings";
    case "mod.open": return p.action.args?.name === "customize" ? "Open Customize" : null;
  }
}

export default class Toast extends View {
  render() {
    const k = look(theme());
    const p = props() ?? {};
    const [glyph, ink] = status(k, p);
    const label = actionLabel(p);
    const title = p.title || p.body || "Notification";
    const body = p.title && p.body;
    return h_flex().id("toast").w_full().min_w(0).pl(13).pr(6).py(12).gap(10).items_start()
      .cursor_pointer()
      .on_click((_event, cx) => {
        if (p.details) cx.write_to_clipboard(p.details);
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .child(h_flex().size(28).flex_none().rounded(9).items_center().justify_center()
        .when(!p.icon, (el) => el.bg(ink.bg))
        .child(p.icon ? image(p.icon).size(24) : svg(glyph).size(18).text_color(ink.fg)))
      .child(v_flex().flex_1().min_w(0).pt(4).gap(3)
        .child(div().id("toast-title").flex_none().h(20).truncate().font_semibold().text_size(13.5).line_height("20px")
          .text_color(k.foreground).tooltip(title).child(title))
        .when(Boolean(body), (el) => el.child(v_flex().id("toast-message").flex_none().max_h(54).overflow_y_scroll()
          .child(div().flex_none().text_size(12.5).line_height("18px").text_color(k.text_secondary).child(body))))
        .when(Boolean(label), (el) => el.child(h_flex().id("toast-action").flex_none().mt(5).gap(4).items_center()
          .text_color(k.accent_text).text_size(12).line_height("18px").font_semibold()
          .hover((s) => s.text_color(k.foreground))
          .when(Boolean(p.details), (row) => row.child(svg(kx("copy")).size(16)))
          .child(label)
          .when(!p.details, (row) => row.child(svg(kx("chev")).size(14))))));
  }
}
