// The working look: a short arc turning once a second on a faint track, as the agent ring does.
// Each mod that shows it keeps a copy, as mods can't import each other's files; scripts/look.test.ts
// keeps them equal. `size` is the spinner's width in px; an old call's dot size (under 6) means 13.

import { div, svg } from "gpui-kit";

export const TURN = 1000;
const I = (name) => `mods/workspace-chrome/icons/ring/${name}.svg`;

// The arc is 22% of the ring: long enough to read as moving, short enough to read as a spinner.
export const loader = (color, size = 13, track = null) => {
  const s = size < 6 ? 13 : size;
  return div().size(s).flex_none().relative()
    .when(Boolean(track), (el) => el.child(svg(I("track")).size(s).absolute().top(0).left(0).text_color(track)))
    .child(svg(I("arc-22")).size(s).absolute().top(0).left(0).text_color(color).spin(TURN));
};
