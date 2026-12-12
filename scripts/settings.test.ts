import { test, expect, mock, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";

// The real Settings screen with recording fakes: every page draws, and what its switches change.
type El = { calls: [string, any[]][]; kids: any[] };
function make(): any {
  const el: El = { calls: [], kids: [] };
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === "el") return el;
      if (k === "when") return (on: unknown, f: (s: any) => any) => (on ? f(self) : self);
      if (k === "child") return (kid: any) => (el.kids.push(kid), self);
      if (k === "children") return (kids: any[]) => (el.kids.push(...kids), self);
      if (k === "hover") return () => self;
      return (...args: any[]) => (el.calls.push([k, args]), self);
    },
  });
  return self;
}
const mine = (n: any): El | null => (n && typeof n === "object" && n.el ? n.el : null);
const all = (e: El): El[] => [e, ...e.kids.flatMap((k) => (mine(k) ? all(mine(k)!) : []))];
const arg = (e: El, name: string) => e.calls.findLast(([k]) => k === name)?.[1][0];
const byId = (root: El, id: string) => all(root).find((e) => arg(e, "id") === id);
const words = (root: El) => all(root).flatMap((e) => e.kids.filter((k) => typeof k === "string"));
const handler = (e: El, name: string) => e.calls.find(([k]) => k === name)?.[1].at(-1);

const file = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8"));
const colors = { background: file.background, ...file.colors };
let state: { shared: Record<string, any>; file: string; platform?: string };
const input = { on: () => {}, value: () => "", focus: () => {}, set_value: () => {}, set_selected_range: () => {} };
mock.module("gpui-kit", () => ({ View: class {}, div: make, svg: (path: string) => make().path(path), image: make }));
mock.module("gpui-base", () => ({ h_flex: make, v_flex: make, InputState: { new: () => input }, Input: { new: make } }));
mock.module("herdr", () => ({
  hc: async () => ({ code: 0, stdout: '{"machines":[]}', stderr: "" }),
  run: () => {},
  theme: () => colors,
  fonts: () => ["Geist"],
  updates: () => ({ app: { version: "0.4.0", updates: true }, core: { version: "0.1.15" }, checks: true }),
  settings: () => ({ zoom: 1, font_family: "Geist Mono", font_size: 13, ui_font_family: "Geist", theme: "kavex" }),
  layouts: () => ["main"],
  shared: (k: string) => state.shared[k],
  setShared: (k: string, v: any) => { state.shared[k] = v; },
  appHome: () => "/home",
  home: () => "/home",
  exec: async () => ({ code: 0, stdout: "{}", stderr: "" }),
  spaces: () => [],
  terminals: () => [],
  panes: () => [],
  window: () => ({ platform: state.platform ?? "linux" }),
  readTextFile: async () => state.file,
  writeTextFile: async (_path: string, text: string) => { state.file = text; },
  playSound: () => {},
  props: () => ({ overlay: "ov" }),
  closeOverlay: () => {},
  layout: () => null,
}));
const { default: Settings } = await import("../defaults/frame/settings/main.js");

const cx: any = { notify: () => {}, spawn: () => {}, focus_handle: () => ({ focus: () => {} }), timer: { every: () => {} } };
const open = (section = "look") => {
  const view: any = new Settings();
  view.init({}, cx);
  view.section = section;
  view.machineList = [];
  return { view, draw: () => view.render(cx).el as El };
};
const click = (root: El, id: string) => handler(byId(root, id)!, "on_click")({}, cx);
const knob = (root: El, id: string) => arg(byId(root, `${id}-knob`)!, "left");

beforeEach(() => { state = { shared: { layout: "main" }, file: "{}" }; });

test("every page draws", () => {
  for (const page of ["look", "machines", "recovery", "alerts", "updates"]) expect(all(open(page).draw()).length).toBeGreaterThan(10);
});

test("it's a full page: the canvas behind, and the page on a card", () => {
  const root = open().draw(), page = byId(root, "st-body")!;
  expect([arg(root, "bg"), arg(root, "p"), arg(root, "gap")]).toEqual([colors.canvas, 8, 8]);
  expect(root.calls.some(([k]) => k === "size_full")).toBe(true);
  const panel = all(root).find((e) => e.kids.some((k) => mine(k) === page))!;
  expect([arg(panel, "bg"), arg(panel, "rounded"), arg(panel, "border_color")]).toEqual([colors.panel, 16, undefined]);
  expect(words(root)).toContain("Look");
});

test("Settings navigation shows Back and the five pages with their icons", () => {
  const tree = open("look").draw();
  const rows = [
    ["st-close", "kx/back"], ["st-s-look", "kx/look"], ["st-s-machines", "heroicons/server-stack"], ["st-s-recovery", "kx/refresh"],
    ["st-s-alerts", "heroicons/bell"], ["st-s-updates", "heroicons/arrow-down-tray"],
  ];
  const nav = mine(tree.kids[0])!;
  expect(all(nav).map((el) => arg(el, "id")).filter(Boolean)).toEqual(rows.map(([id]) => id));
  for (const [id, path] of rows) {
    const glyph = all(byId(tree, id)!).find((el) => arg(el, "path"));
    expect(arg(glyph!, "path")).toBe(`mods/workspace-chrome/icons/${path}.svg`);
  }
  expect(words(byId(tree, "st-close")!)).toContain("Back");
});

test("Back starts at the panel top and the first section lines up with the heading", () => {
  for (const platform of ["macos", "linux", "windows"]) {
    state.platform = platform;
    const root = open().draw(), nav = mine(root.kids[0])!;
    const back = byId(nav, "st-close")!, first = byId(nav, "st-s-look")!;
    expect(mine(nav.kids[0])).toBe(back);
    expect(mine(nav.kids[1])).toBe(first);
    expect((arg(nav, "pt") ?? 0) + (arg(back, "mt") ?? 0)).toBe(0);
    const content = mine(byId(root, "st-body")!.kids[0])!;
    const firstTop = arg(back, "h") + arg(back, "mb") + arg(nav, "gap") + (arg(first, "mt") ?? 0);
    // GPUI gives the 21 px heading a 34 px line.
    expect(firstTop + arg(first, "h") / 2).toBe(arg(content, "pt") + 34 / 2);
  }
});

test("the shown page is marked with the selected fill", () => {
  const row = byId(open("alerts").draw(), "st-s-alerts")!, other = byId(open("alerts").draw(), "st-s-look")!;
  expect([arg(row, "bg"), arg(row, "text_color")]).toEqual([colors.selected, colors.foreground]);
  expect(arg(other, "bg")).toBeUndefined();
  expect(arg(other, "text_color")).toBe(colors.text_secondary);
});

test("settings sit on cards, and rows have no lines between them", () => {
  const root = open("alerts").draw();
  const cards = all(root).filter((e) => arg(e, "bg") === colors.card && arg(e, "rounded") === 16);
  expect(cards.map((c) => [arg(c, "p"), arg(c, "border_color")])).toEqual([[6, undefined]]);
  expect(all(root).some((e) => e.calls.some(([k]) => k === "border_b"))).toBe(false);
});

test("section labels are sentence case, and numbers are mono", () => {
  const root = open().draw();
  expect(words(root)).toContain("Layout");
  expect(words(root)).toContain("Size and fonts");
  expect(words(root)).not.toContain("LAYOUT");
  const zoom = all(root).find((e) => e.kids.includes("100%"))!;
  expect(arg(zoom, "font_family")).toBe("JetBrains Mono");
});

test("buttons are 30 px pills, and the appearance segments sit in a well", () => {
  const root = open().draw(), reset = byId(root, "st-zoom-reset")!, appearance = byId(root, "st-ap-system")!;
  expect([arg(reset, "h"), arg(reset, "rounded"), arg(reset, "bg")]).toEqual([30, 15, colors.pill]);
  expect([arg(appearance, "h"), arg(appearance, "bg")]).toEqual([28, colors.pill]);
  expect(arg(byId(root, "st-ap")!, "bg")).toBe(colors.well);
});

test("a switch's knob slides, and an on switch is the accent", () => {
  const root = open("alerts").draw(), track = byId(root, "st-sounds")!, knobEl = byId(root, "st-sounds-knob")!;
  expect(arg(track, "bg")).toBe(colors.accent);
  expect([arg(knobEl, "left"), arg(knobEl, "transition")]).toEqual([18, "left"]);
});

test("Kavex has one theme: Look offers its appearance, and no other theme to pick", () => {
  const root = open().draw();
  expect(words(root)).toContain("Appearance");
  expect(["st-ap-system", "st-ap-light", "st-ap-dark"].every((id) => byId(root, id))).toBe(true);
  expect(all(root).some((e) => String(arg(e, "id") ?? "").startsWith("st-t-"))).toBe(false);
  expect(words(root)).not.toContain("Each layout keeps its own light and dark theme.");
});

test("the fonts default to JetBrains Mono and Figtree", () => {
  const { view, draw } = open();
  view.picking = "font";
  expect(words(draw())).toContain("Default (JetBrains Mono)");
  view.picking = "ui_font";
  expect(words(draw())).toContain("Default (Figtree)");
});

test("an accent writes it and the colors drawn from it to settings.json; the themes' own takes them away", async () => {
  state.file = JSON.stringify({ colors: { panel: "#101010" } });
  let task: Promise<unknown> | null = null;
  const live: any = { ...cx, spawn: (f: any) => { task = f(live); } };
  const { draw } = open();
  expect(handler(byId(draw(), "st-accent-violet")!, "on_click")).toBeUndefined();
  handler(byId(draw(), "st-accent-blue")!, "on_click")({}, live);
  await task;
  const solid = ["accent", "accent_text", "row_ring", "chip_active_ring", "inspect_hover_outline", "inspect_selected_outline", "inspect_label_bg"];
  expect(JSON.parse(state.file).colors).toEqual({
    panel: "#101010", ...Object.fromEntries(solid.map((key) => [key, "#6f8cff"])), accent_text_soft: "#6f8cff29", inspect_fill: "#6f8cff29",
  });
  expect(handler(byId(draw(), "st-accent-blue")!, "on_click")).toBeUndefined();
  handler(byId(draw(), "st-accent-violet")!, "on_click")({}, live);
  await task;
  expect(JSON.parse(state.file).colors).toEqual({ panel: "#101010" });
});

test("both panels start on, and each switch turns its own off and on", () => {
  const { draw } = open();
  expect([knob(draw(), "st-panel-files"), knob(draw(), "st-panel-changes")]).toEqual([18, 18]);
  click(draw(), "st-panel-files");
  expect(state.shared["workspace.panels"]).toEqual(["changes"]);
  expect([knob(draw(), "st-panel-files"), knob(draw(), "st-panel-changes")]).toEqual([2, 18]);
  click(draw(), "st-panel-changes");
  expect(state.shared["workspace.panels"]).toEqual([]);
  click(draw(), "st-panel-files");
  expect(state.shared["workspace.panels"]).toEqual(["files"]);
});

test("the default workspace has no Tabs placement picker", () => {
  const root = open().draw();
  expect(byId(root, "st-tabs-On top")).toBeUndefined();
  expect(byId(root, "st-tabs-On the right")).toBeUndefined();
});

test("panels are only offered in the layout that has them", () => {
  state.shared.layout = "terminals";
  const root = open().draw();
  expect(byId(root, "st-panel-files")).toBeUndefined();
  expect(byId(root, "st-usage")).toBeUndefined();
});

test("Usage limits starts on, and off leaves nothing saved behind", () => {
  state.shared.usage = { checkedAt: 1, entries: {} };
  state.shared["usage.opencode"] = true;
  const { draw } = open();
  expect(knob(draw(), "st-usage")).toBe(18);
  click(draw(), "st-usage");
  expect(state.shared).toMatchObject({ "usage.enabled": false, usage: null, "usage.opencode": null, "usage.warned": null });
  expect(knob(draw(), "st-usage")).toBe(2);

  state.shared.usage = { checkedAt: 2, entries: {} };
  click(draw(), "st-usage");
  expect(state.shared["usage.enabled"]).toBe(true);
  expect(state.shared.usage).toEqual({ checkedAt: 2, entries: {} });
});
