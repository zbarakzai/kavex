// The bar on top of a peeked agent (an overlay the agents list opens for a
// sub-agent, or a terminal address link): who it is and how it's doing, ↗ to
// go to its pane (or, without one, keep it as a tab of the shown space), ✕ to
// close. Props: { terminal, overlay }.

import { View, div } from "gpui-kit";
import { h_flex } from "gpui-base";
import { agents, terminals, panes, run, theme, props, closeOverlay } from "herdr";
import { agentLogo, badge, button, iconButton, look } from "./look.js";
import { loader } from "./loader.js";

const CLOSE = "mods/workspace-chrome/icons/close.svg";

export default class Peek extends View {
  init(_props, cx) {
  }

  term() {
    return terminals().find((t) => t.address === props()?.terminal);
  }

  status() {
    const addr = props()?.terminal;
    return agents().find((a) => a.address === addr)?.status ?? this.term()?.status ?? null;
  }

  // The Peek board's 34 px bar, on the dialog's own fill: the status glyph, the agent's logo and
  // name, its status in the kit's mono capitals, where it came from, then go to / keep and close.
  render() {
    const k = look(theme());
    const { terminal, overlay } = props() ?? {};
    const term = this.term();
    const st = this.status();
    const parent = term?.parent ? terminals().find((p) => p.address === term.parent) : null;
    const home = panes().some((p) => p.terminal === terminal);
    const glyph = st === "idle" ? "○" : st ? "●" : "·";
    const color = (k.status[st] ?? k.status.idle).fg;
    return h_flex()
      .size_full()
      .pl(12)
      .pr(6)
      .gap(10)
      .items_center()
      .text_size(13)
      .text_color(k.foreground)
      .child(st === "working"
        ? h_flex().size(12).flex_none().items_center().justify_center().child(loader(k.agent_ring_arc_working, 12, k.agent_ring_track))
        : div().w(12).flex_none().text_center().text_size(12).text_color(color).child(glyph))
      .when(Boolean(term?.program?.icon), (el) => el.child(agentLogo(term.program, 18, k)))
      .child(div().min_w(0).truncate().font_medium().child(term?.name || term?.template || term?.program?.name || terminal || ""))
      .when(Boolean(st), (el) => el.child(badge(k, st)))
      .when(Boolean(parent), (el) => el.child(div().min_w(0).truncate().text_color(k.muted).child(`from ${parent.name || parent.address}`)))
      .child(div().flex_1())
      .child(button(k, "keep", home ? "↗ go to" : "↗ keep", "ghost", {
        small: true,
        onClick: () => {
          run(home ? "pane.focus" : "terminal.keep", { terminal });
          closeOverlay(overlay);
        },
      }))
      .child(iconButton(k, "close", CLOSE, { size: 26, label: "Close", onClick: () => closeOverlay(overlay) }));
  }
}
