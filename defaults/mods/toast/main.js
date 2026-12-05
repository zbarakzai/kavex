// How notifications look. Anything can post one with notify({ title, body,
// level, icon, action }); replace this mod to restyle them all. Click to
// run its action (e.g. go to the agent) and dismiss it.

import { View, div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, theme } from "herdr";
import { look } from "./look.js";

// The leading dot's color by level. An agent's own toasts say what it did: one that needs you
// comes as an error and is amber, the only thing that is; one that finished comes as info.
function dot(k, p) {
  if (p.action?.name === "agent.focus") return p.level === "error" ? k.status.blocked.dot : k.status.done.dot;
  return { error: k.status.failed.dot, warning: k.status.blocked.dot, success: k.status.done.dot }[p.level] ?? k.text_secondary;
}

export default class Toast extends View {
  render(cx) {
    const k = look(theme());
    const p = props() ?? {};
    return h_flex()
      .id("toast")
      .size_full()
      .min_h(56)
      .px(16)
      .py(12)
      .gap(12)
      .items_center()
      .cursor_pointer()
      .on_click((_event, cx) => {
        if (p.details) cx.write_to_clipboard(p.details);
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .when(Boolean(p.details), (el) => el.tooltip("Copy error details"))
      .child(h_flex().size(20).flex_none().items_center().justify_center()
        .child(p.icon ? image(p.icon).w(18).h(18).flex_none() : div().size(8).rounded(4).flex_none().bg(dot(k, p))))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .overflow_hidden()
          .child(div().truncate().font_semibold().text_size(13).text_color(k.foreground).child(p.title ?? ""))
          .when(Boolean(p.body), (el) => el.child(div().truncate().text_size(12).text_color(k.muted).child(p.body ?? ""))),
      )
      .when(Boolean(p.details), (el) => el.child(
        div().id("toast-copy").flex_none().text_size(12).text_color(k.text_secondary)
          .hover((s) => s.text_color(k.foreground)).child("Copy"),
      ));
  }
}
