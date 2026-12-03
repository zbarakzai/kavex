// Settings' own pieces, drawn as the Settings boards draw them where the shared kit (look.js)
// differs: buttons (600 only on primary and danger, 13 px at both heights), the settings row and
// its card, a segmented control with regular-weight segments, a stepper with 28 px sides, and a
// toggle whose knob slides.

import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { MONO, kx, sectionLabel, spinner } from "./look.js";

const KNOB = { duration: 140, easing: "ease-out" };

// A page's title: 21 / 600.
export const pageTitle = (t, text) => div().px(4).text_size(21).font_semibold().text_color(t.foreground).child(text);

// A group: its label, then what's in it, 10 px apart.
export const section = (t, label, ...body) => v_flex().w_full().gap(10)
  .when(Boolean(label), (el) => el.child(div().px(4).child(sectionLabel(t, label))))
  .children(body.filter(Boolean));

// Rows sit on a card: the card fill, radius 16, 6 px inside.
export const card = (t, ...rows) => v_flex().w_full().p(6).rounded(16).bg(t.card).children(rows.filter(Boolean));

// One setting: what it is on the left, its control on the right. The title and the line under it
// are text, or an element drawn by the caller.
export function row(t, title, about, control) {
  return h_flex().w_full().px(12).py(11).gap(16).items_center()
    .child(v_flex().flex_1().min_w(0).gap(3)
      .child(typeof title === "string" ? div().text_size(13.5).text_color(t.foreground).child(title) : title)
      .when(Boolean(about), (el) => el.child(typeof about === "string" ? div().text_size(12.5).line_height("18px").text_color(t.text_secondary).child(about) : about)))
    .when(Boolean(control), (el) => el.child(h_flex().flex_none().gap(8).items_center().child(control)));
}

// A line under a card or a page.
export const note = (t, text, color = t.muted) => div().px(4).text_size(12.5).line_height("19px").text_color(color).child(text);

// A result: a check and the line in the done green, or the line in red.
export const result = (t, ok, text) => h_flex().px(4).gap(8).items_start().text_size(13).line_height("19px").text_color(ok ? t.done : t.failed)
  .when(ok, (el) => el.child(svg(kx("check")).size(16).mt(1).flex_none()))
  .child(div().flex_1().min_w(0).child(text));

// kind: primary (solid) | secondary (pill) | ghost | danger. opts: { small, icon, busy, disabled, onClick, tooltip }
export function button(t, id, label, kind = "secondary", opts = {}) {
  const off = opts.disabled;
  const [bg, fg] = off ? [t.card, t.text_faint]
    : kind === "primary" ? [t.solid, t.solid_foreground]
    : kind === "danger" ? [t.status.failed.bg, t.failed_text]
    : kind === "ghost" ? [null, t.text_secondary]
    : [t.pill, t.foreground];
  const h = opts.small ? 26 : 30;
  return h_flex().id(id).h(h).px(opts.small ? 11 : 14).gap(6).flex_none().items_center().justify_center().rounded(h / 2)
    .text_size(13).text_color(fg).whitespace_nowrap()
    .when(!off && (kind === "primary" || kind === "danger"), (el) => el.font_semibold())
    .when(Boolean(bg), (el) => el.bg(bg))
    .when(Boolean(opts.tooltip), (el) => el.tooltip(opts.tooltip))
    .when(!off && !opts.busy, (el) => el.cursor_pointer()
      .hover((s) => (kind === "ghost" ? s.bg(t.hover).text_color(t.foreground) : s.opacity(0.88)))
      .when(Boolean(opts.onClick), (b) => b.on_click(opts.onClick)))
    .when(Boolean(opts.busy), (el) => el.child(spinner(t, 12, fg)))
    .when(Boolean(opts.icon) && !opts.busy, (el) => el.child(svg(opts.icon).size(16).flex_none()))
    .child(label);
}

// The toggle: 36 x 20, the accent when on; the white knob slides across.
// opts: { disabled (no click, 45%), tooltip }
export function toggle(t, id, on, onClick, opts = {}) {
  return div().id(id).relative().w(36).h(20).flex_none().rounded(10)
    .bg(on ? t.accent : t.hover_strong)
    .when(Boolean(opts.tooltip), (el) => el.tooltip(opts.tooltip))
    .when(Boolean(opts.disabled), (el) => el.opacity(0.45))
    .when(!opts.disabled && Boolean(onClick), (el) => el.cursor_pointer().on_click(onClick))
    .child(div().id(`${id}-knob`).absolute().top(2).left(on ? 18 : 2).size(16).rounded(8).bg(t.accent_foreground).transition("left", KNOB));
}

// The segmented control: a well tray, 3 px inside, radius 12; 28 px segments, the chosen one on
// the pill fill. options: [{ id, label, tooltip? }]. opts: { disabled }
export function segmented(t, id, options, value, onPick, opts = {}) {
  return h_flex().id(id).p(3).gap(2).flex_none().items_center().rounded(12).bg(t.well)
    .when(Boolean(opts.disabled), (el) => el.opacity(0.5))
    .children(options.map((o) => h_flex().id(`${id}-${o.id}`).h(28).px(14).flex_none().items_center().justify_center().rounded(9)
      .text_size(13).text_color(o.id === value ? t.foreground : t.text_secondary)
      .when(o.id === value, (el) => el.bg(t.pill))
      .when(Boolean(o.tooltip), (el) => el.tooltip(o.tooltip))
      .when(o.id !== value && !opts.disabled, (el) => el.cursor_pointer().hover((s) => s.text_color(t.foreground))
        .on_click((e, cx) => onPick(o.id, e, cx)))
      .child(o.label)));
}

// The stepper: a 30 px pill; minus and plus 28 px, radius 9; the value mono 12, `width` wide.
export function stepper(t, id, value, onMinus, onPlus, width = 44) {
  const side = (part, onClick) => h_flex().id(`${id}-${part}`).size(28).flex_none().items_center().justify_center().rounded(9)
    .text_color(t.text_secondary).cursor_pointer().hover((s) => s.bg(t.hover_strong).text_color(t.foreground)).on_click(onClick)
    .child(svg(kx(part)).size(16));
  return h_flex().id(id).h(30).px(1).flex_none().items_center().rounded(15).bg(t.pill)
    .child(side("minus", onMinus))
    .child(div().w(width).flex_none().text_center().font_family(MONO).text_size(12).text_color(t.foreground).child(value))
    .child(side("plus", onPlus));
}

// A busy line: the spinner and what it's doing.
export const doing = (t, text) => h_flex().flex_none().gap(6).items_center().text_size(12).text_color(t.muted)
  .child(spinner(t, 11, t.foreground)).child(text);
