// Customize: a screen over the whole window, with its own sidebar. Opened by the footer's button
// (`mod.open {name: "customize"}`); Esc or Back closes it, and terminals keep running behind.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { closeOverlay, props, theme, window } from "herdr";
import { kx, look } from "./look.js";
import { SkillsPage } from "./skills-page.js";

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;
const PAGES = [
  { id: "skills", title: "Skills", icon: I("heroicons/square-3-stack-3d") },
  { id: "review", title: "Code review", icon: kx("file") },
];

export default class Customize extends View {
  init(_props, cx) {
    const asked = props()?.page;
    this.page = PAGES.some((p) => p.id === asked) ? asked : "skills";
    this.skills = new SkillsPage();
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (this.page === "skills") this.skills.open(cx);
  }

  close() {
    this.skills.release();
    closeOverlay(props()?.overlay);
  }

  navRow(t, id, icon, title, on, onClick) {
    return h_flex().id(id).h(30).flex_none().pl(8).pr(12).gap(10).items_center().rounded(9).cursor_pointer()
      .text_color(on ? t.foreground : t.text_secondary)
      .when(on, (el) => el.bg(t.selected))
      .when(!on, (el) => el.hover((s) => s.bg(t.hover).text_color(t.foreground)))
      .on_click(onClick)
      .child(h_flex().size(20).flex_none().items_center().justify_center().child(svg(icon).size(16)))
      .child(div().flex_1().min_w(0).truncate().text_size(13).child(title));
  }

  sidebar(t) {
    const mac = window()?.platform === "macos";
    return v_flex().w(272).flex_none().h_full().px(4).pt(6).gap(1)
      // The window's own buttons sit over the top left on macOS.
      .when(mac, (el) => el.child(div().h(30).flex_none()))
      .child(h_flex().id("cz-back").h(30).flex_none().mt(8).mb(10).pl(8).pr(12).gap(10).items_center().rounded(9).cursor_pointer().text_color(t.text_secondary)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(() => this.close())
        .child(h_flex().size(20).flex_none().items_center().justify_center().child(svg(I("heroicons/chevron-left")).size(12)))
        .child(div().text_size(13).child("Back to Kavex")))
      .child(div().px(10).pb(8).text_size(14.5).font_semibold().text_color(t.foreground).child("Customize"))
      .children(PAGES.map((p) => this.navRow(t, `cz-p-${p.id}`, p.icon, p.title, p.id === this.page, (_e, cx) => {
        this.page = p.id;
        if (p.id === "skills") this.skills.open(cx);
        this.handle.focus();
        cx.notify();
      })));
  }

  review(t) {
    return v_flex().w_full().gap(4)
      .child(div().text_size(21).font_semibold().text_color(t.foreground).child("Code review"))
      .child(div().text_size(13).text_color(t.text_secondary).child("Review changes with your agents."))
      .child(v_flex().w_full().pt(120).px(16).gap(8).items_center()
        .child(h_flex().size(40).rounded(13).items_center().justify_center().bg(t.card).text_color(t.muted).child(svg(kx("file")).size(16)))
        .child(div().text_size(13).text_color(t.text_secondary).child("Coming soon"))
        .child(div().text_size(12).text_color(t.muted).child("Code review settings will be here.")));
  }

  render(cx) {
    const t = look(theme());
    return h_flex().id("customize").track_focus(this.handle).size_full().p(8).gap(8).bg(t.canvas).text_size(13).text_color(t.foreground)
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        cx.stop_propagation();
        if (this.page === "skills" && this.skills.escape()) cx.notify();
        else this.close();
      })
      .child(this.sidebar(t))
      .child(div().flex_1().min_w(0).h_full().rounded(16).overflow_hidden().bg(t.panel)
        .child(div().id("cz-body").size_full().overflow_y_scrollbar()
          .child(h_flex().w_full().justify_center().px(28).py(40)
            .child(v_flex().w_full().max_w(820).min_w(0)
              .child(this.page === "skills" ? this.skills.render(t, cx) : this.review(t))))));
  }
}
