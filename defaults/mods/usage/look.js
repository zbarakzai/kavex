// The window's design tokens by name, under any theme, and the shared components drawn from them:
// the kavex themes have every name, the others stand in with their nearest colors. Each mod that
// draws the design keeps a copy, as mods can't import each other's files; scripts/look.test.ts
// keeps them equal. Sizes and colors follow the Kavex redesign handoff (HANDOFF.md, tokens.json).

import { div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";

export const MONO = "JetBrains Mono";

export const soft = (color, alpha) => `${color.slice(0, 7)}${alpha}`;

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;
// The design's own outline glyphs (icons/kx), for what Heroicons has no match for.
export const kx = (name) => I(`kx/${name}`);

export function look(t) {
  const status = (name, label, word, color, bg = soft(color, "21"), dot = color) => ({
    label,
    word,
    bg: t[`status_${name}_bg`] ?? bg,
    fg: t[`status_${name}_fg`] ?? color,
    dot: t[`status_${name}_dot`] ?? dot,
  });
  const group = (name, color) => ({
    text: t[`group_${name}`] ?? color,
    tint: t[`group_${name}_tint`] ?? soft(color, "24"),
    row: t[`group_${name}_row`] ?? soft(color, "42"),
    ring: t[`group_${name}_ring`] ?? soft(color, "66"),
    card: t[`group_${name}_card`] ?? t.raised,
  });
  const added = t.added ?? t.ansi2, removed = t.removed ?? t.ansi1;
  const accent = t.accent;
  const blocked = t.blocked;
  const rose = group("rose", t.group_violet ?? t.ansi5);
  return {
    ...t,
    clear: soft(t.surface, "00"),
    panel: t.panel ?? t.surface,
    panel_border: t.panel_border ?? t.border,
    card: t.card ?? t.raised,
    card_border: t.card_border ?? t.border,
    well: t.well ?? t.canvas,
    popover: t.popover ?? t.raised,
    hover_strong: t.hover_strong ?? t.hover,
    row_selected_strong: t.row_selected_strong ?? t.selected,
    row_active_hover: t.row_active_hover ?? t.raised,
    row_pressed: t.row_pressed ?? t.selected,
    row_dragging: t.row_dragging ?? t.raised,
    row_ring: t.row_ring ?? accent,
    row_name: t.row_name ?? t.foreground,
    chip_active: t.chip_active ?? t.selected,
    chip_active_ring: t.chip_active_ring ?? accent,
    pill: t.pill ?? t.raised,
    pill_ring: t.pill_ring ?? t.border,
    pill_selected: t.pill_selected ?? t.selected,
    tile: t.tile ?? t.raised,
    tile_text: t.tile_text ?? t.muted,
    text_secondary: t.text_secondary ?? t.foreground,
    text_faint: t.text_faint ?? t.dim,
    label: t.label ?? t.muted,
    line_number: t.line_number ?? t.dim,
    accent_text: t.accent_text ?? accent,
    // A translucent wash of the accent (selection, picked rows), never a text color.
    accent_text_soft: t.accent_text_soft ?? soft(accent, "29"),
    solid: t.solid ?? t.foreground,
    solid_foreground: t.solid_foreground ?? t.background,
    added,
    removed,
    failed: t.failed ?? blocked,
    failed_text: t.failed_text ?? t.failed ?? blocked,
    diff_text: t.diff_text ?? t.foreground,
    diff_added_row: t.diff_added_row ?? soft(added, "1f"),
    diff_added_gutter: t.diff_added_gutter ?? soft(added, "33"),
    diff_removed_row: t.diff_removed_row ?? soft(removed, "1f"),
    diff_removed_gutter: t.diff_removed_gutter ?? soft(removed, "33"),
    diff_collapsed_row: t.diff_collapsed_row ?? t.hover,
    diff_collapsed_gutter: t.diff_collapsed_gutter ?? t.selected,
    inspect_hover_outline: t.inspect_hover_outline ?? accent,
    inspect_selected_outline: t.inspect_selected_outline ?? accent,
    inspect_fill: t.inspect_fill ?? soft(accent, "29"),
    inspect_label_bg: t.inspect_label_bg ?? accent,
    inspect_label_text: t.inspect_label_text ?? t.accent_foreground,
    inspect_region: t.inspect_region ?? t.ansi4,
    agent_ring_track: t.agent_ring_track ?? t.hover_strong ?? t.border,
    agent_ring_arc: t.agent_ring_arc ?? t.muted,
    agent_ring_arc_working: t.agent_ring_arc_working ?? t.working ?? t.foreground,
    agent_ring_arc_high: t.agent_ring_arc_high ?? blocked,
    rail: t.rail ?? t.border,
    window_close_hover: t.window_close_hover ?? "#c42b1c",
    dialog_dim: t.dialog_dim ?? "#00000059",
    // label: the pane header's and Peek's mono capitals. word: the sidebar's sentence case.
    status: {
      done: status("done", "DONE", "Done", t.done),
      working: status("working", "WORKING", "Working", t.working),
      blocked: status("needs", "NEEDS YOU", "Needs you", blocked),
      failed: status("failed", "FAILED", "Failed", t.failed ?? blocked),
      idle: status("idle", "IDLE", "Idle", t.muted, soft(t.foreground, "0f"), t.idle),
      queued: status("queued", "QUEUED", "Queued", t.dim, soft(t.foreground, "0f"), t.idle),
    },
    // Violet left the groups: it's the accent now. Saved violet groups show as rose.
    groups: { blue: group("blue", t.ansi4), teal: group("teal", t.ansi6), rose, violet: rose },
  };
}

// Groups saved before there were three colors keep the nearest one. Never amber: that's "needs you".
const NEAREST = { ansi4: "blue", ansi5: "rose", ansi6: "teal", ansi2: "teal", violet: "rose" };
export const groupHue = (k, color) => k.groups[NEAREST[color] ?? color] ?? k.groups.blue;
export const GROUP_COLORS = ["blue", "teal", "rose"];

// What fills a tab: its own color from "tab.colors", else its group's, if one was picked for the
// group (`fill`): the color every group has by itself is only its name's. "none" keeps a tab clear.
export function tabHue(k, color, group) {
  if (color) return color === "none" ? null : groupHue(k, color);
  return group?.fill ? groupHue(k, group.color) : null;
}

// No letter spacing anywhere in the design: kept for callers, it draws the text as it is.
export function spaced(text, size) {
  return div().flex_none().font_family(MONO).text_size(size).child(text);
}

const sentence = (text) => (text === text.toUpperCase() ? text.charAt(0) + text.slice(1).toLowerCase() : text);

// "Spaces", "Agents", settings group headings: sentence case, 12 px, semibold, the label grey.
export const sectionLabel = (k, text) => div().flex_none().text_size(12).font_semibold().text_color(k.label).child(sentence(text));

// The pane header's and Peek's status: mono capitals in an 18 px pill.
export function badge(k, status) {
  const s = k.status[status] ?? k.status.idle;
  return h_flex().h(18).px(7).gap(5).flex_none().items_center().rounded(9).bg(s.bg).text_color(s.fg)
    .font_family(MONO).text_size(10).font_medium()
    .child(div().size(5).flex_none().rounded(3).bg(s.dot))
    .child(s.label);
}

// "Needs you" and "Failed": always spelled out in the sidebar, a 20 px pill with its dot.
export function statusPill(k, status) {
  const s = k.status[status] ?? k.status.idle;
  return h_flex().h(20).pl(7).pr(8).gap(6).flex_none().items_center().rounded(10).bg(s.bg).text_color(s.fg)
    .text_size(12).font_medium()
    .child(div().size(6).flex_none().rounded(3).bg(s.dot))
    .child(s.word);
}

// How long ago, in a row's few letters.
export function duration(ms) {
  const m = Math.floor(ms / 60000);
  if (m < 1) return "<1m";
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h` : `${Math.floor(h / 24)}d`;
}

// An agent's or program's icon on its tile.
export function tile(program, size, k) {
  const inner = size - 8;
  const glyph = !program?.icon ? svg(I("terminal")).size(inner).text_color(k.tile_text)
    : program.tint ? svg(program.icon).size(inner).text_color(program.color ?? k.foreground) : image(program.icon).size(inner);
  return h_flex().size(size).flex_none().items_center().justify_center().rounded(size / 3).bg(program?.tile ?? k.tile).child(glyph);
}

// An agent's round logo, `size` across (18 in the sidebar ring, 20 in tabs), no tile behind it.
export function agentLogo(program, size, k) {
  if (!program?.icon) return h_flex().size(size).flex_none().items_center().justify_center().rounded(size / 2).bg(k.pill)
    .child(svg(I("terminal")).size(Math.round(size * 0.66)).text_color(k.text_secondary));
  if (program.tint) return h_flex().size(size).flex_none().items_center().justify_center().rounded(size / 2).bg(program.tile ?? k.pill)
    .child(svg(program.icon).size(Math.round(size * 0.66)).text_color(program.color ?? k.foreground));
  return image(program.icon).size(size).flex_none().rounded(size / 2);
}

// The arc of `percent` (1..100) of a 26 px ring, from 12 o'clock clockwise.
const arc = (percent) => I(`ring/arc-${Math.max(1, Math.min(100, Math.round(percent)))}`);

// The agent's ring: its length is the context used, it spins while the agent works, and it turns
// amber from 80%. No context and not working: no ring, the logo stays where it is.
// opts: { context: number | null, working: boolean, size: 26 }.
export function agentRing(k, logo, { context = null, working = false, size = 26 } = {}) {
  const has = typeof context === "number";
  const high = has && context >= 80;
  const color = high ? k.agent_ring_arc_high : working ? k.agent_ring_arc_working : k.agent_ring_arc;
  const box = div().size(size).flex_none().relative().flex().items_center().justify_center();
  if (!has && !working) return box.child(logo);
  const length = has ? context : 22;
  return box
    .child(svg(I("ring/track")).size(size).absolute().top(0).left(0).text_color(k.agent_ring_track))
    .when(length > 0, (el) => el.child(svg(arc(length)).size(size).absolute().top(0).left(0).text_color(color)
      .when(working, (s) => s.spin(1000))))
    .child(logo);
}

// The working spinner: a short arc turning once a second.
export const spinner = (k, size = 14, color = k.agent_ring_arc_working) => div().size(size).flex_none().relative()
  .child(svg(I("ring/track")).size(size).absolute().top(0).left(0).text_color(k.agent_ring_track))
  .child(svg(arc(22)).size(size).absolute().top(0).left(0).text_color(color).spin(1000));

// A key cap: mono 10.5 px on the pill grey, radius 5.
export const keycap = (k, text) => div().flex_none().px(6).py(1).rounded(5).bg(k.pill).text_color(k.text_secondary)
  .font_family(MONO).text_size(10.5).child(text);

// Key caps then what they do: "↑↓ Move", "Enter Add", "Esc Leave".
export const keyHint = (k, keys, what) => h_flex().flex_none().gap(5).items_center()
  .children((Array.isArray(keys) ? keys : [keys]).map((key) => keycap(k, key)))
  .when(Boolean(what), (el) => el.child(div().text_size(12).text_color(k.muted).child(what)));

// Icon buttons: 24, 26, 28 or 30 px; the icon about half. Hover: card fill. Active: pill fill and
// foreground. A 6 px badge dot top right (accent, or amber for "needs you").
// opts: { size, active, disabled, badge (a color), tooltip, label (accessible name), onClick, glyph (an element instead of an icon path) }
export function iconButton(k, id, icon, opts = {}) {
  const size = opts.size ?? 26;
  const color = opts.disabled ? k.text_faint : opts.active ? k.foreground : k.text_secondary;
  return h_flex().id(id).size(size).flex_none().relative().items_center().justify_center().rounded(Math.round(size / 3))
    .text_color(color)
    .when(Boolean(opts.active), (el) => el.bg(k.pill))
    .when(!opts.disabled, (el) => el.cursor_pointer().hover((s) => s.bg(opts.active ? k.pill : k.card).text_color(k.foreground)))
    .when(Boolean(opts.label ?? opts.tooltip), (el) => el.accessibility_label(opts.label ?? opts.tooltip))
    .when(Boolean(opts.tooltip), (el) => el.tooltip(opts.tooltip))
    .when(Boolean(opts.onClick) && !opts.disabled, (el) => el.on_click(opts.onClick))
    .child(opts.glyph ?? svg(icon).size(16).flex_none())
    .when(Boolean(opts.badge), (el) => el.child(div().absolute().top(3).right(3).size(6).rounded(3).bg(opts.badge)));
}

// Buttons. One rule: the primary is solid (white on dark, near-black on light); the accent is never
// a fill. kind: primary | secondary | ghost | danger. opts: { small, icon, busy, disabled, onClick, grow }
export function button(k, id, label, kind = "secondary", opts = {}) {
  const off = opts.disabled;
  const [bg, fg] = off ? [k.card, k.text_faint]
    : kind === "primary" ? [k.solid, k.solid_foreground]
    : kind === "danger" ? [k.status.failed.bg, k.failed_text]
    : kind === "ghost" ? [null, k.text_secondary]
    : [k.pill, k.foreground];
  const h = opts.small ? 26 : 30;
  // 13 px at both heights; only primary and danger are 600.
  return h_flex().id(id).h(h).px(opts.small ? 11 : 14).gap(6).flex_none().items_center().justify_center().rounded(h / 2)
    .text_size(13).text_color(fg)
    .when(!off && (kind === "primary" || kind === "danger"), (el) => el.font_semibold())
    .when(Boolean(bg), (el) => el.bg(bg))
    .when(Boolean(opts.grow), (el) => el.flex_1())
    .when(!off && !opts.busy, (el) => el.cursor_pointer()
      .hover((s) => kind === "ghost" ? s.bg(k.hover).text_color(k.foreground) : s.opacity(0.88))
      .when(Boolean(opts.onClick), (b) => b.on_click(opts.onClick)))
    .when(Boolean(opts.busy), (el) => el.child(spinner(k, 12, fg)))
    .when(Boolean(opts.icon) && !opts.busy, (el) => el.child(svg(opts.icon).size(16).flex_none()))
    .child(label);
}

// The toggle: 36 x 20, accent when on, hover_strong when off, 45% when disabled; the white 16 px
// knob slides across.
export function toggle(k, id, on, opts = {}) {
  return div().id(id).relative().w(36).h(20).flex_none().rounded(10)
    .bg(on ? k.accent : k.hover_strong)
    .when(Boolean(opts.disabled), (el) => el.opacity(0.45))
    .when(!opts.disabled, (el) => el.cursor_pointer().when(Boolean(opts.onClick), (b) => b.on_click(opts.onClick)))
    .when(Boolean(opts.label), (el) => el.accessibility_label(opts.label))
    .child(div().id(`${id}-knob`).absolute().top(2).left(on ? 18 : 2).size(16).rounded(8).bg(k.accent_foreground)
      .transition("left", { duration: 140, easing: "ease-out" }));
}

// The segmented control: a well tray, 3 px padding, radius 12; segments 28 px (small 24), radius
// 9, regular weight; the chosen one is the pill fill. options: [{ id, label, tooltip? }].
export function segmented(k, id, options, value, onPick, opts = {}) {
  const h = opts.small ? 24 : 28;
  return h_flex().id(id).p(3).gap(2).flex_none().items_center().rounded(12).bg(k.well)
    .children(options.map((o) => h_flex().id(`${id}-${o.id}`).h(h).px(opts.small ? 10 : 14).flex_none().items_center().justify_center().rounded(9)
      .text_size(opts.small ? 12 : 13)
      .text_color(o.id === value ? k.foreground : k.text_secondary)
      .when(o.id === value, (el) => el.bg(k.pill))
      .when(o.id !== value, (el) => el.cursor_pointer().hover((s) => s.text_color(k.foreground)))
      .when(Boolean(o.tooltip), (el) => el.tooltip(o.tooltip))
      .on_click((e, cx) => onPick(o.id, e, cx))
      .child(o.label)));
}

// The stepper: a 30 px pill; minus and plus 28 px, radius 9; the mono 12 value, 44 px wide.
export function stepper(k, id, value, onMinus, onPlus, opts = {}) {
  const side = (sid, icon, onClick, off) => h_flex().id(`${id}-${sid}`).size(28).flex_none().items_center().justify_center().rounded(9)
    .text_color(off ? k.text_faint : k.text_secondary)
    .when(!off, (el) => el.cursor_pointer().hover((s) => s.bg(k.hover_strong).text_color(k.foreground)).on_click(onClick))
    .child(svg(icon).size(16));
  return h_flex().id(id).h(30).px(1).flex_none().items_center().rounded(15).bg(k.pill)
    .child(side("minus", kx("minus"), onMinus, opts.minDisabled))
    .child(div().min_w(opts.width ?? 44).flex_none().text_center().font_family(MONO).text_size(12).text_color(k.foreground).child(String(value)))
    .child(side("plus", kx("plus"), onPlus, opts.maxDisabled));
}

// Use the secondary canvas when a menu would disappear into its host panel.
export const popoverOn = (k, host) => k.popover.toLowerCase() === host.toLowerCase() ? k.canvas : k.popover;

// Menus: popover fill, radius 14, 6 px padding (the overlay's frame draws the fill and shadow).
// Items 30 px, radius 9, 10 px gaps, an optional leading icon, a trailing mono hint, a trailing tick.
// The pointed or keyboard-selected item is the pill fill (the hover grey barely shows on a popover).
// item: { icon, label, hint, checked, danger, disabled, swatch (a color), sub (second line), onClick, selected }
export function menuItem(k, id, item) {
  const off = item.disabled;
  const fg = off ? k.text_faint : item.danger ? k.failed_text : k.foreground;
  return h_flex().id(id).min_h(30).px(10).gap(10).flex_none().items_center().rounded(9).text_size(13).text_color(fg)
    .when(Boolean(item.selected), (el) => el.bg(k.pill))
    .when(!off, (el) => el.cursor_pointer().hover((s) => s.bg(item.danger ? k.status.failed.bg : k.pill))
      .when(Boolean(item.onClick), (b) => b.on_click(item.onClick)))
    .when(Boolean(item.swatch), (el) => el.child(div().size(10).flex_none().rounded(5).bg(item.swatch)))
    .when(Boolean(item.icon), (el) => el.child(svg(item.icon).size(16).flex_none().text_color(off ? k.text_faint : item.danger ? k.failed_text : k.text_secondary)))
    .when(Boolean(item.glyph), (el) => el.child(item.glyph))
    .child(item.sub
      ? v_flex().flex_1().min_w(0).py(5).child(div().truncate().child(item.label)).child(div().truncate().text_size(12).text_color(k.muted).child(item.sub))
      : div().flex_1().min_w(0).truncate().child(item.label))
    .when(Boolean(item.hint), (el) => el.child(div().flex_none().font_family(MONO).text_size(10.5).text_color(k.muted).child(item.hint)))
    .when(Boolean(item.checked), (el) => el.child(svg(kx("check")).size(16).flex_none().text_color(k.accent)));
}

export const menuSeparator = (k) => div().h(1).mx(8).my(5).flex_none().bg(k.border);

// A caption over a run of items ("Start an agent", "Sort agents"): 26 px, 12 px label grey.
export const menuCaption = (k, text) => h_flex().h(26).px(10).flex_none().items_center().text_size(12).text_color(k.label).child(text);

// The text input's frame: 34 px (compact 30), radius 10, the well fill, a 1 px border; accent when
// focused, failed on error. Put the Input (or a search icon and the Input) inside.
export const inputFrame = (k, { focused = false, error = false, compact = false } = {}) => h_flex()
  .h(compact ? 30 : 34).px(11).gap(8).items_center().rounded(10).bg(k.well).border_1()
  .border_color(error ? k.failed : focused ? k.accent : k.border);

// A card: the card fill, radius 16.
export const card = (k) => v_flex().rounded(16).bg(k.card);

// A settings row in a card (the card 6 px inside): the title 13.5 and the line under it on the
// left, the control on the right.
export const settingsRow = (k, title, description, control) => h_flex().w_full().px(12).py(11).gap(16).items_center()
  .child(v_flex().flex_1().min_w(0).gap(3)
    .child(div().text_size(13.5).text_color(k.foreground).child(title))
    .when(Boolean(description), (el) => el.child(div().text_size(12.5).line_height("18px").text_color(k.text_secondary).child(description))))
  .when(Boolean(control), (el) => el.child(control));

// A dialog's title row: title 15 / 600, the "Esc" cap, an optional close.
export const dialogTitle = (k, title, extra) => h_flex().w_full().flex_none().gap(10).items_center()
  .child(div().flex_1().min_w(0).truncate().text_size(15).font_semibold().text_color(k.foreground).child(title))
  .when(Boolean(extra), (el) => el.child(extra))
  .child(keycap(k, "Esc"));

// An empty list: a 36 px icon tile and one line.
export const emptyLine = (k, icon, text) => v_flex().w_full().py(24).gap(10).items_center()
  .when(Boolean(icon), (el) => el.child(h_flex().size(36).rounded(12).items_center().justify_center().bg(k.card).text_color(k.muted).child(svg(icon).size(16))))
  .child(div().text_size(13).text_color(k.muted).child(text));
