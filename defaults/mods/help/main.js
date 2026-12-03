// The keybind list (Kavex's prefix+?), grouped, filterable by typing.
// Reads keys.json through keys(); edit keys.json to change any of them.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { keys, props, closeOverlay, theme } from "herdr";
import { look, dialogTitle, inputFrame, MONO } from "./look.js";

const GROUPS = [
  ["spaces", /^space\./],
  ["tabs", /^tabs?\./],
  ["panes", /^pane\./],
  ["agents", /^agent\./],
  ["terminal", /^terminal\.|^send:/],
  ["window", /./],
];

function label(action) {
  if (action.startsWith("send:")) return "type " + JSON.stringify(action.slice(5));
  const [name, arg] = action.split(":");
  const words = name.replace(/[._]/g, " ");
  return arg ? `${words} ${arg}` : words;
}

export default class Help extends View {
  init(_props, cx) {
    this.filter = "";
    this.input = InputState.new({ placeholder: "Type to filter…" });
    this.input.on("change", (_e, cx) => { this.filter = this.input.value(); cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  // The Keybinds board: the dialog's title and Esc cap, the filter field, then each group's
  // caption over rows of the keys (mono, the accent's text color) and what they do.
  render(cx) {
    const k = look(theme());
    const f = this.filter.toLowerCase();
    const all = keys().filter((b) => !f || b.keys.includes(f) || label(b.action).includes(f));
    const seen = new Set();
    const groups = GROUPS.map(([name, re]) => {
      const rows = all.filter((b) => !seen.has(b) && re.test(b.action) && (seen.add(b) || true));
      return [name, rows];
    }).filter(([, rows]) => rows.length > 0);
    return v_flex()
      .id("help")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "escape") return closeOverlay(props().overlay);
      })
      .size_full()
      .min_h(0)
      .p(20)
      .gap(14)
      .text_size(13)
      .child(dialogTitle(k, "Keybinds"))
      .child(inputFrame(k, { focused: true }).flex_none()
        .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(k.foreground)))
      .child(
        v_flex()
          .flex_1()
          .min_h(0)
          .overflow_y_scrollbar()
          .children(
            groups.map(([name, rows]) =>
              v_flex()
                .flex_none()
                .child(h_flex().h(26).px(10).items_center().text_size(12).text_color(k.muted).child(name))
                .children(
                  rows.map((b) =>
                    h_flex()
                      .h(28)
                      .px(10)
                      .flex_none()
                      .items_center()
                      .child(div().w(220).flex_none().truncate().font_family(MONO).text_size(12).text_color(k.accent_text).child(b.keys + (b.section !== "global" ? `  (${b.section})` : "")))
                      .child(div().flex_1().min_w(0).truncate().text_color(k.text_secondary).child(label(b.action))),
                  ),
                ),
            ),
          ),
      );
  }
}
