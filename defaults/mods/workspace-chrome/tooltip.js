// The chrome's one tooltip: the pill fill, radius 9, 12 px text, the small shadow, and any muted
// lines under it. Also shipped in Agents and Workspace chrome, since each mod loads its own files.
import { div } from "gpui-kit";
import { v_flex, HoverCard } from "gpui-base";

// The tip keeps this far from its trigger, on the side `anchor` names.
const AWAY = 8;
const away = (el, side) => side === "left" ? el.ml(AWAY) : side === "right" ? el.mr(AWAY) : side === "top" ? el.mt(AWAY) : el.mb(AWAY);

// `anchor` is the tip's own edge that meets the trigger: "bottom_center" sits above it,
// "left_center" to its right. `sub`: more lines (one, or a list), in the muted grey.
export function tooltip(id, label, trigger, k, { anchor = "bottom_center", sub = null } = {}) {
  const content = v_flex().role("tooltip").max_w(260).gap(2).px(10).py(6).rounded(9).bg(k.pill).shadow_sm().text_size(12)
    .child(div().truncate().text_color(k.foreground).child(label))
    .children((sub === null ? [] : [].concat(sub)).map((line) => div().text_color(k.muted).child(line)));
  return HoverCard.new(`kavex-chrome-tooltip-${id}`).anchor(anchor).open_delay(300).close_delay(0).trigger(trigger)
    .content(away(content, anchor.split("_")[0]));
}

// The collapsed sidebar's: to the right of its button.
export const railTooltip = (id, label, button, k) => tooltip(id, label, button, k, { anchor: "left_center" });
