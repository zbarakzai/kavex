// One window for this launch's unpresented spotlights. The app supplies the
// release range; only entries shown in full here count as presented.
import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { theme, props, closeOverlay, presentUpdateNotes, updates } from "herdr";
import { button, iconButton, look } from "./look.js";
import { versionHeader, releaseItems } from "./release-notes.js";

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;
const keep = (_e, cx) => cx.stop_propagation();

export default class WhatsNew extends View {
  init(_props, cx) {
    this.notes = props()?.notes ?? [];
    presentUpdateNotes(this.notes.filter(n => n.spotlight).map(n => n.version));
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.timer.after(600, () => this.handle.focus());
  }

  done() {
    closeOverlay(props().overlay);
  }

  releaseNotes(k) {
    const body = v_flex().gap(28);
    for (const note of this.notes) {
      const current = updates().notes?.find(n => n.version === note.version) ?? note;
      const entry = v_flex().gap(14)
        .child(versionHeader(k, note))
        .child(releaseItems(k, current, { width: this.notesWidth, onSizeChange: (size, cx) => { this.notesWidth = size.width; cx.notify(); } }));
      body.child(entry);
    }
    return body;
  }

  render() {
    const k = look(theme());
    return v_flex()
      .id("whatsnew").track_focus(this.handle).size_full().text_size(13).text_color(k.foreground)
      .on_key_down((e, cx) => {
        if (e.key === "escape" || e.key === "enter") {
          this.done();
          cx.stop_propagation();
        }
      })
      // Only the title row drags the window.
      .child(h_flex().flex_none().h(52).cursor_grab().pl(20).pr(10).gap(10).items_center()
        .child(div().relative().size(32).flex_none()
          .child(image("mods/workspace-chrome/logo-base.svg").size_full())
          .child(svg("mods/workspace-chrome/logo-horns.svg").absolute().inset_0().size_full().text_color(k.accent)))
        .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().child("What's new in Kavex"))
        .child(iconButton(k, "wn-close", I("heroicons/x-mark"), { label: "Close", onClick: () => this.done() }).on_mouse_down("left", keep)))
      .child(div().relative().flex_1().min_h(0)
        .on_mouse_down("left", keep)
        .child(div().id("wn-body").size_full().overflow_y_scroll()
          .child(div().px(22).pt(6).pb(18).child(this.releaseNotes(k))))
        .child(Scrollbar.vertical("wn-body").mode("always").absolute().inset_0()))
      .child(h_flex().flex_none().pl(22).pr(18).pt(12).pb(16).gap(8).items_center()
        .on_mouse_down("left", keep)
        .child(div().flex_1().min_w(0).text_color(k.muted).child("Something off or missing? Settings › Send feedback."))
        .child(button(k, "wn-done", "Got it", "primary", { onClick: () => this.done() }).font_semibold()));
  }
}
