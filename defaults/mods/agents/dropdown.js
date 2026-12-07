import { div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { look, MONO } from "./look.js";

// From here the context is nearly full: the bar turns amber, as the row's ring and percent do.
const HIGH = 80;

function count(n) {
  if (n === undefined || n === null) return "?";
  const short = (value, unit) => `${value < 100 ? Number(value.toFixed(1)) : Math.round(value)}${unit}`;
  return n < 1000 ? String(n) : n < 999500 ? short(n / 1e3, "k") : short(n / 1e6, "M");
}

function money(cost) {
  if (cost === undefined) return "no price";
  return cost > 0 && cost < 0.01 ? "<$0.01" : `$${cost.toFixed(2)}`;
}

// The session's model, how full its context is, what it would cost on the API, and its tokens.
// Not ready: the one line that says why (no usage yet, or what to set up).
export function dropdown(t, session) {
  const k = look(t);
  if (session.state !== "ready") {
    return div().w_full().p(14).line_height(1.5).text_size(13)
      .text_color(session.state === "waiting" ? k.text_secondary : k.muted).child(session.say ?? "");
  }
  const { used, total, percent } = session.context;
  const known = percent !== undefined;
  const shownPercent = known ? Number(percent.toFixed(2)) : undefined;
  const size = used === null ? "?" : count(used);
  const context = total ? (used === undefined ? `${count(total)} max` : `${size} / ${count(total)}`) : size;
  const figure = () => h_flex().flex_none().gap(5).items_center().font_family(MONO).text_size(12).text_color(k.foreground);
  const line = (label, value) => h_flex().w_full().items_center()
    .child(div().flex_1().min_w(0).text_color(k.muted).child(label))
    .child(value);
  const { input, output, cached } = session.tokens;
  return v_flex()
    .w_full()
    .p(14)
    .gap(12)
    .text_size(13)
    .child(div().font_semibold().text_color(k.foreground).child(session.model))
    .child(v_flex().w_full().gap(6)
      .child(line("Context", figure().child(context).when(known, (el) => el.child("·").child(`${shownPercent}%`))))
      .when(known, (el) => el.child(div().w_full().h(6).flex_none().rounded(3).bg(k.pill).overflow_hidden()
        .child(div().h_full().w(`${Math.min(100, percent)}%`).rounded(3).bg(percent >= HIGH ? k.agent_ring_arc_high : k.accent)))))
    .child(line("API cost", figure().child(money(session.cost))))
    .child(line("Tokens", figure().child(`in ${count(input)} · out ${count(output)} · cached ${count(cached)}`)))
    .child(div().text_size(12).text_color(k.muted).child(session.estimated ? "Estimated at API prices, not what you paid." : "What this would cost on the API, not what you paid."));
}
