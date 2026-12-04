import { div, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { settings } from "herdr";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const GAP = 10;

// "0.8.2  Dec 3": the version, then the day it shipped.
export function versionHeader(k, note) {
  const [year, month, day] = note.date.split("-");
  const date = year && MONTHS[Number(month) - 1] && Number(day)
    ? `${MONTHS[Number(month) - 1]} ${Number(day)}` : note.date;
  return h_flex().gap(10).items_baseline()
    .child(div().text_size(16).font_semibold().text_color(k.foreground).child(note.version))
    .child(div().text_size(13).text_color(k.muted).child(date));
}

// A highlight card: its media edge to edge at its own aspect ratio (`width` px wide), then
// the headline and the detail.
function highlight(k, item, width) {
  const card = v_flex().flex_1().min_w(0).rounded(14).bg(k.card).overflow_hidden();
  for (const media of item.media) card.child(image(media.path).w_full().h(Math.max(1, width) * media.height / media.width).flex_none());
  const text = v_flex().px(14).pt(12).pb(14).gap(3);
  if (item.headline) text.child(div().text_size(13).font_medium().text_color(k.foreground).child(item.headline));
  if (item.detail) text.child(div().text_size(12).line_height("18px").text_color(k.text_secondary).child(item.detail));
  return card.child(text);
}

// The highlights two to a row (a lone one takes the row), then "Also fixed".
export function releaseItems(k, note, { width = 0, onSizeChange } = {}) {
  const body = v_flex().id(`release-items-${note.version}`).gap(14);
  if (onSizeChange) body.on_size_change(onSizeChange);
  const full = width / settings().zoom;
  const highlights = note.items.filter(item => !item.fixed);
  const each = highlights.length === 1 ? full : (full - GAP) / 2;
  for (let i = 0; i < highlights.length; i += 2) {
    const pair = highlights.slice(i, i + 2);
    // An odd last card keeps its half: the media heights were worked out for it.
    body.child(h_flex().w_full().gap(GAP).items_stretch()
      .children(pair.map(item => highlight(k, item, each)))
      .when(pair.length === 1 && highlights.length > 1, (el) => el.child(div().flex_1())));
  }
  const fixes = note.items.filter(item => item.fixed);
  if (fixes.length) {
    const list = v_flex().gap(8);
    for (const item of fixes) {
      list.child(div().text_size(13).line_height("20px").text_color(k.text_secondary).child(`• ${[item.headline, item.detail].filter(Boolean).join(" ")}`));
      for (const media of item.media) list.child(image(media.path).w_full().h(Math.max(1, full) * media.height / media.width).rounded(10));
    }
    body.child(v_flex().gap(10).child(div().text_size(12).font_semibold().text_color(k.muted).child("Also fixed")).child(list));
  }
  return body;
}
