import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

// The logos, caption, gap, and vertical padding at their full size.
export const EMPTY_ART_MIN_HEIGHT = 112;

// A round logo `size` across on the pill grey.
const disc = (k, size, glyph) => h_flex().size(size).flex_none().items_center().justify_center().rounded(size / 2).bg(k.pill).child(glyph);

// Three of the agents Kavex knows, Claude Code in the middle, over the caption. With no room for
// them (a short Agents panel), the caption alone. `caption`: what's missing ("No agents yet").
export function emptyState(k, showArt, caption = "No agents yet") {
  return v_flex().id("agents-empty").w_full().px(10).py(showArt ? 26 : 8).gap(10).flex_none().items_center()
    .when(showArt, (el) => el.child(h_flex().gap(6).flex_none().items_center()
      // Full-color image() SVGs are decoded at their intrinsic size: this copy is drawn large.
      .child(image("mods/agents/icons/codex.svg").size(26).flex_none().rounded(13))
      // Claude's mark in its own orange, the one color here that isn't the theme's.
      .child(disc(k, 32, svg("icons/claude.svg").size(20).text_color("#D97757")))
      .child(disc(k, 26, svg("icons/opencode.svg").size(16).text_color(k.text_secondary)))))
    .child(div().text_size(12).text_color(k.muted).child(caption));
}
