// Asks before something destructive, e.g. "Close space?". Opened as a
// dialog with props { title, detail, command: { name, args }, cancel?, yes?, danger? }.
// Enter confirms (runs the command), Esc cancels. `yes` names the button; `danger` makes it red.
// `cancel` ({ name, args }) runs when the dialog closes any other way.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { run, props, closeOverlay, theme } from "herdr";
import { look, button, dialogTitle } from "./look.js";

// What can't be taken back says what it does, in red.
const DANGER = { "changes.revert": "Revert", "files.remove": "Delete" };

export default class Confirm extends View {
  init(_props, cx) {
    this.handle = cx.focus_handle();
    this.handle.focus();
  }

  yes() {
    const p = props();
    this.answered = true;
    closeOverlay(p.overlay);
    run(p.command.name, p.command.args ?? {});
  }

  close() {
    const cancel = props()?.cancel;
    if (!this.answered && cancel) run(cancel.name, cancel.args ?? {});
  }

  render(cx) {
    const k = look(theme());
    const p = props() ?? {};
    const named = DANGER[p.command?.name];
    const danger = p.danger ?? Boolean(named);
    return v_flex()
      .id("confirm")
      .track_focus(this.handle)
      .on_key_down((e, cx) => {
        if (e.key === "enter") this.yes();
        else if (e.key === "escape") closeOverlay(props().overlay);
        else return;
        cx.stop_propagation();
      })
      .size_full()
      .min_h(0)
      .p(20)
      .gap(14)
      .text_size(13)
      .child(dialogTitle(k, p.title ?? "Are you sure?"))
      .child(div().flex_1().min_h(0).overflow_y_scrollbar().line_height(1.5).text_color(k.text_secondary).child(p.detail ?? ""))
      .child(
        h_flex()
          .flex_none()
          .mt(4)
          .gap(8)
          .items_center()
          .child(div().flex_1().min_w(0))
          .child(button(k, "no", "Cancel", "ghost", { onClick: () => closeOverlay(props().overlay) }))
          .child(button(k, "yes", p.yes ?? named ?? "Confirm", danger ? "danger" : "primary", { onClick: () => this.yes() }).font_semibold()),
      );
  }
}
