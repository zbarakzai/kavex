// The window's minimize, maximize and close buttons, where the system draws none
// (`window().buttons`). Only the tab bar above the terminals draws them, at its right end,
// whatever else is open beside it: the side panel and the Tabs column never do.

import { div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, window } from "herdr";

const SIZE = 26, GAP = 4; // each button, and the room between them

const stop = (_e, cx) => cx.stop_propagation();

// The three buttons in a row, for the end of the tab bar: the toolbar's icon buttons, a size
// down. Close turns the system's red on hover, with a white icon.
export function windowButtons(k) {
  const w = window(), native = w.platform === "windows";
  const icon = (name) => svg(`mods/workspace-chrome/icons/${name}.svg`).size(16);
  // A press is the button's, not the draggable bar's: a right one there opens the system's window menu.
  const button = (id, glyph, command, label) => div().id(id).size(SIZE).flex_none().flex().items_center().justify_center().rounded(8)
    .text_color(k.text_secondary).cursor_pointer().accessibility_label(label)
    .on_mouse_down("left", stop).on_mouse_down("right", stop).on_click(() => run(command)).child(glyph);
  const quiet = (s) => s.bg(k.card).text_color(k.foreground);
  return h_flex().id("window-buttons").flex_none().gap(GAP).items_center()
    .child(button("minimize", native ? icon("win-minimize") : "−", "window.minimize", "Minimize").hover(quiet))
    .child(button("maximize", native ? icon(w.maximized ? "win-restore" : "win-maximize") : "□", "window.maximize", w.maximized ? "Restore" : "Maximize").hover(quiet))
    .child(button("close-window", icon(native ? "win-close" : "close"), "window.close", "Close").hover((s) => s.bg(k.window_close_hover).text_color(k.accent_foreground)));
}
