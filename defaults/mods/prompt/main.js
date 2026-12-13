// A text prompt. Enter saves, Esc cancels.
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes, terminals, shared } from "herdr";
import { look, button, dialogTitle, inputFrame } from "./look.js";
import { editWorker } from "./worker.js";
import { tabAgents } from "./titles.js";

// Keyboard, double-click and terminal menus all enter here without an automatic title.
function initialValue(p) {
  if (p.value || p.command?.name !== "tab.rename") return p.value ?? "";
  const id = p.command.args?.id;
  for (const space of spaces()) {
    const tab = space.tabs?.find(t => t.id === id);
    if (tab) {
      const agent = tabAgents(space, panes(), terminals(), shared("agents.titles")).get(id);
      return tab.named ? tab.name : agent?.title ?? tab.name ?? "";
    }
  }
  return "";
}

export default class Prompt extends View {
  init(_props, cx) {
    this.initial = initialValue(props() ?? {});
    this.text = this.initial;
    this.input = InputState.new({ value: this.text });
    if (this.text) this.input.set_selected_range({ start: 0, end: this.text.length });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); cx.notify(); });
    this.input.on("submit", () => this.submit());
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.input.focus();
    cx.timer.after(600, () => this.input.focus());
    this.handle = cx.focus_handle();
  }

  submit() {
    const p = props();
    closeOverlay(p.overlay);
    // Accepting an unchanged suggestion must not freeze an automatic title or tab number.
    if ((p.worker || p.command?.name === "tab.rename") && this.text === this.initial) return;
    if (p.worker) editWorker(p.worker, "name", this.text.trim());
    else run(p.command.name, { ...(p.command.args ?? {}), name: this.text });
  }

  key(e, cx) {
    if (e.key === "escape") { closeOverlay(props().overlay); cx.stop_propagation(); }
  }

  // The Dialogs board: the title with its Esc cap; "Name" over the field and its hint; Cancel
  // and Save at the right, Save the solid one.
  render() {
    const k = look(theme());
    const p = props() ?? {};
    const hint = p.command?.name === "tab.rename" ? "Leave blank to restore the automatic name." : p.hint;
    return v_flex().id("prompt").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .w_full().min_h(0).p(20).gap(14).text_size(13).text_color(k.foreground)
      .child(dialogTitle(k, (p.title ?? "").replace(/^./, (c) => c.toUpperCase())))
      .child(v_flex().flex_none().gap(6)
        .child(div().text_size(12).text_color(k.text_secondary).child("Name"))
        .child(inputFrame(k, { focused: this.inputFocused }).w_full()
          .child(Input.new(this.input).flex_1().h_full().text_size(13).text_color(k.foreground)))
        .when(Boolean(hint), (el) => el.child(div().text_size(12).text_color(k.muted).child(hint))))
      .child(h_flex().flex_none().mt(4).gap(8).items_center()
        .child(div().flex_1().min_w(0))
        .child(button(k, "pm-cancel", "Cancel", "ghost", { onClick: () => closeOverlay(p.overlay) }))
        .child(button(k, "pm-save", "Save", "primary", { onClick: () => this.submit() }).font_semibold()));
  }
}
