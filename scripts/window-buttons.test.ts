import { test, expect, mock, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";

// The real tab bar, Tabs column and side panel header, drawn into a tree of the calls they make.
// Where the system draws no window buttons (`window().buttons`), only the tab bar draws them.
type El = { calls: [string, any[]][]; kids: any[]; hover?: El; self: any };
function make(): any {
  const el: El = { calls: [], kids: [], self: null };
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === "el") return el;
      if (k === "when") return (on: unknown, f: (s: any) => any) => (on ? f(self) : self);
      if (k === "child" || k === "trigger") return (kid: any) => (el.kids.push(kid), self);
      if (k === "children") return (kids: any[]) => (el.kids.push(...kids), self);
      if (k === "hover") return (f: (s: any) => any) => { const sheet = make(); f(sheet); el.hover = sheet.el; return self; };
      return (...args: any[]) => (el.calls.push([k, args]), self);
    },
  });
  el.self = self;
  return self;
}
const mine = (n: any): El | null => (n && typeof n === "object" && n.el ? n.el : null);
const all = (e: El): El[] => [e, ...e.kids.flatMap((k) => (mine(k) ? all(mine(k)!) : []))];
const arg = (e: El, name: string) => e.calls.findLast(([k]) => k === name)?.[1][0];
const has = (e: El, name: string) => e.calls.some(([k]) => k === name);
const byId = (root: El, id: string) => all(root).find((e) => arg(e, "id") === id);
const handler = (e: El, name: string, button?: string) => e.calls.find(([k, a]) => k === name && (!button || a[0] === button))?.[1].at(-1);
const icons = (e: El) => all(e).filter((x) => has(x, "path")).map((x) => arg(x, "path"));

const shipped = readFileSync(new URL("../defaults/layouts/main.json", import.meta.url), "utf8");
const colors = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8")).colors;
const WINDOWS = { platform: "windows", titlebar: "none", buttons: true, maximized: false, fullscreen: false, active: true };

let state: { window: any; layout: any; shared: Record<string, any>; ran: [string, unknown][]; focus: string; agent?: string; pane?: any; tab?: any };
const icon = (path: string) => { const s = make(); s.el.calls.push(["path", [path]]); return s; };
mock.module("gpui-kit", () => ({ View: class {}, div: make, image: make, svg: icon }));
mock.module("gpui-base", () => ({ h_flex: make, v_flex: make, HoverCard: { new: (id: string) => make().id(id) } }));
mock.module("herdr", () => ({
  spaces: () => [{ id: "s", active: true, machine: null, tabs: [{ id: "a", name: "a", active: true, status: null, ...state.tab }] }],
  knownAgents: async () => [],
  panes: () => [{ tab: "a", pane: "p", terminal: "t", focused: true, program: { name: "a" }, ...state.pane }],
  terminals: () => [],
  focused: () => ({ terminal: state.focus, agent: state.agent }),
  machines: () => [{ name: null, layout: "ready" }],
  theme: () => colors,
  layout: () => state.layout,
  run: (name: string, args: unknown) => void state.ran.push([name, args]),
  openOverlay: () => "overlay",
  closeOverlay: () => {},
  shared: (k: string) => state.shared[k],
  setShared: (k: string, v: any) => { state.shared[k] = v; },
  settings: () => ({ zoom: 1 }),
  nextCommand: () => new Promise(() => {}),
  window: () => state.window,
  home: () => "/home",
}));
(globalThis as any).localStorage ??= { getItem: () => null, setItem: () => {} };
const { default: Tabs } = await import("../defaults/mods/tabs/main.js");
const { default: TabsColumn } = await import("../defaults/mods/tabs-column/main.js");
const { panelHeader } = await import("../defaults/mods/files/panel.js");
const { look } = await import("../defaults/mods/tabs/look.js");
const k = look(colors);

const cx: any = { notify: () => {}, spawn: () => {}, focus_handle: () => ({ focus: () => {}, is_focused: () => false }), timer: { every: () => {}, after: () => {} } };
const draw = (Mod: any) => { const view = new Mod(); view.init({}, cx); return view.render(cx).el as El; };
const header = (panel: string) => panelHeader(look(colors), panel).el as El;
const places = () => ({ tabs: draw(Tabs), column: draw(TabsColumn), files: header("files"), changes: header("changes") });
const holders = () => Object.entries(places()).filter(([, root]) => byId(root, "close-window")).map(([name]) => name);

function show(ids: { panel?: boolean; column?: boolean; width?: number; active?: string }) {
  const root = JSON.parse(shipped), find = (id: string) => root.children.find((n: any) => n.id === id);
  find("panel").hidden = !ids.panel;
  if (ids.active) find("panel").children[0].active = ids.active;
  if (ids.column) root.children.push({ id: "tabs-column", type: "block", content: { mod: "tabs-column" } });
  if (ids.width) find("panel").size.px = ids.width;
  state.layout = root;
  return root;
}

beforeEach(() => {
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: () => null, setItem() {},
  } });
  state = { window: WINDOWS, layout: null, shared: {}, ran: [], focus: "t" };
  show({});
});

test("the terminal bar, column and current tab show the same full title through rename and reset", () => {
  const title = "Restore the browser annotation dropdown after a refresh without losing the current draft";
  state.pane = { status: "idle", title };
  const expectName = (expected: string) => {
    for (const [mod, id] of [[Tabs, "tab-a"], [TabsColumn, "column-a"], [Tabs, "tab-current"]] as const) {
      show({ column: id === "tab-current" });
      state.shared["tabs.placement"] = id === "tab-current" ? "right" : "top";
      const label = all(byId(draw(mod), id)!).find(el => el.kids.includes(expected))!;
      expect(has(label, "truncate")).toBe(true);
      expect(arg(label, "tooltip")).toBe(expected);
    }
  };
  expectName(title);
  state.tab = { name: "My task", named: true };
  state.pane.title = "New title";
  expectName("My task");
  state.tab = { name: "1", named: false };
  expectName("New title");
  state.pane.title = "Working…";
  expectName("Untitled conversation");
  state.pane.status = null;
  expectName("1");
  expect(state.ran.some(([cmd]) => cmd === "tab.rename")).toBe(false);
});

test("legacy open Browser is adopted only once across remounts", () => {
  const storage = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  } });
  localStorage.setItem("panels", JSON.stringify({ s: "browser" }));
  show({ panel: true, active: "browser" });
  draw(Tabs);
  expect(JSON.parse(localStorage.getItem("browser.panels")!)).toEqual({ '["s","t"]': true });
  state.focus = "other";
  state.ran = [];
  draw(Tabs);
  expect(state.ran).toContainEqual(["layout.hide", { id: "panel" }]);
});

test("focused-agent panel visibility follows agents without changing the model terminal", () => {
  show({ panel: true, active: "browser" });
  state.layout.children.push({ id: "agent-view", type: "block", content: { agent: "focused" } });
  state.agent = "first";
  const view = new Tabs(); view.init({}, cx); view.render(cx);
  state.agent = "second";
  state.ran = [];
  view.render(cx);
  expect(state.ran).toContainEqual(["layout.hide", { id: "panel" }]);
  expect(state.focus).toBe("t");
});

test("Browser visibility belongs to each selected agent and switching back restores it", () => {
  const view = new Tabs(); view.init({}, cx);
  show({ panel: true, active: "browser" });
  view.render(cx);
  state.ran = [];
  state.focus = "other";
  view.render(cx);
  expect(state.ran).toContainEqual(["layout.hide", { id: "panel" }]);
  show({ panel: false, active: "browser" });
  view.render(cx);
  state.ran = [];
  state.focus = "t";
  view.render(cx);
  expect(state.ran).toContainEqual(["layout.show", { id: "panel" }]);
  show({ panel: true, active: "browser" });
  view.render(cx);
  show({ panel: false, active: "browser" });
  view.render(cx);
  state.focus = "other"; view.render(cx);
  state.ran = [];
  state.focus = "t"; view.render(cx);
  expect(state.ran).not.toContainEqual(["layout.show", { id: "panel" }]);
});

test("a background Browser open leaves Files alone and shows Browser only for its terminal", () => {
  const view = new Tabs(); view.init({}, cx);
  show({ panel: true, active: "files" });
  view.render(cx);
  state.ran = [];
  view.command('browser.open:["s","worker"]', cx);
  view.render(cx);
  expect(state.ran).toEqual([]);
  state.focus = "worker";
  view.render(cx);
  expect(state.ran.splice(0)).toContainEqual(["layout.select", { stack: "panel-body", child: "browser" }]);
  show({ panel: true, active: "browser" });
  view.render(cx);
  state.focus = "t";
  view.render(cx);
  expect(state.ran).toContainEqual(["layout.select", { stack: "panel-body", child: "files" }]);
});

const STATES = { "nothing on the right": {}, "the side panel open": { panel: true }, "the Tabs column open": { column: true }, "both, mid-switch": { panel: true, column: true } };

test("the tab bar draws them at its right end in every layout state, and nothing else does", () => {
  for (const [name, open] of Object.entries(STATES)) {
    show(open);
    expect(holders(), name).toEqual(["tabs"]);
    const tabs = draw(Tabs);
    expect(tabs.kids.map(mine).at(-1), name).toBe(byId(tabs, "window-buttons")!);
    expect(arg(tabs, "pr"), name).toBe(10);
  }
});

test("the shipped layout keeps grouped tabs on top with a saved right placement", () => {
  state.shared["tabs.placement"] = "right";
  state.shared["tab.groups"] = { test: { name: "Test", color: "blue", tabs: ["a"] } };
  const tabs = draw(Tabs);
  expect(state.layout.children.some((node: any) => node.id === "tabs-column")).toBe(false);
  expect(byId(tabs, "placement")).toBeUndefined();
  expect(byId(tabs, "group-test")).toBeDefined();
  expect(byId(tabs, "tab-scroll")).toBeDefined();
  expect(state.ran.map(([name]) => name)).not.toContain("layout.show");
});

test("scrolling the tab bar or a custom Tabs column does not select a tab", () => {
  for (const [name, root] of Object.entries(places())) {
    if (name !== "tabs" && name !== "column") continue;
    state.ran = [];
    handler(root, "on_scroll_wheel")?.({ delta_lines: { x: 0, y: 1 } }, cx);
    expect(state.ran.map(([command]) => command), name).not.toContain("tab.select");
    expect(has(root, "on_scroll_wheel"), name).toBe(false);
  }
  expect(has(byId(draw(Tabs), "tab-scroll")!, "overflow_x_scroll")).toBe(true);
});

test("with the Tabs column shown the bar still draws, showing the current tab, with the buttons", () => {
  show({ column: true });
  state.shared["tabs.placement"] = "right";
  const tabs = draw(Tabs);
  expect(byId(tabs, "tab-scroll")).toBeUndefined();
  expect(byId(tabs, "close-window")).toBeDefined();
  expect(holders()).toEqual(["tabs"]);
});

test("Files, Changes and Browser each open, select, and close their own view", () => {
  const bar = draw(Tabs), actions = byId(bar, "tab-actions")!;
  expect(arg(actions, "gap")).toBe(2);
  for (const id of ["tab-new", "panel-toggle-files", "panel-toggle-changes", "panel-toggle-browser"]) {
    expect([arg(byId(bar, id)!, "size"), arg(byId(bar, id)!, "rounded")]).toEqual([28, 9]);
  }
  // "+" follows the tabs; the panel buttons stay at the right end.
  expect(byId(actions, "tab-new")).toBeUndefined();
  for (const [id, other, label, icon] of [
    ["files", "changes", "Files", "heroicons/folder"],
    ["changes", "files", "Changes", "git-branch-outline"],
    ["browser", "files", "Browser", "heroicons/globe-alt"],
  ]) {
    show({ active: other });
    const button = byId(draw(Tabs), `panel-toggle-${id}`)!;
    expect(arg(button, "accessibility_label")).toBe(label);
    expect(icons(button)).toEqual([`mods/workspace-chrome/icons/${icon}.svg`]);
    handler(button, "on_click")({}, cx);
    expect(state.ran.splice(0)).toEqual([["layout.select", { stack: "panel-body", child: id }], ["layout.show", { id: "panel" }]]);

    show({ panel: true, active: other });
    handler(byId(draw(Tabs), `panel-toggle-${id}`)!, "on_click")({}, cx);
    expect(state.ran.splice(0)).toEqual([["layout.select", { stack: "panel-body", child: id }]]);

    show({ panel: true, active: id });
    const tabs = draw(Tabs);
    expect(has(byId(tabs, `panel-toggle-${other}`)!, "bg")).toBe(false);
    expect(has(byId(tabs, `panel-toggle-${id}`)!, "bg")).toBe(true);
    handler(byId(tabs, `panel-toggle-${id}`)!, "on_click")({}, cx);
    expect(state.ran.splice(0)).toEqual([["layout.hide", { id: "panel" }]]);
  }
});

test("each toolbar tooltip hangs below its button", () => {
  const tabs = draw(Tabs);
  for (const [id, name] of [["tab-new", "New tab"], ["panel-files", "Files"], ["panel-changes", "Changes"], ["panel-browser", "Browser"]]) {
    const tip = byId(tabs, `kavex-chrome-tooltip-${id}`)!;
    expect(tip, name).toBeDefined();
    expect(arg(tip, "anchor"), name).toBe("top_right");
    const content = mine(arg(tip, "content"))!;
    expect(arg(content, "role"), name).toBe("tooltip");
    expect(all(content).some((el) => el.kids.includes(name)), name).toBe(true);
  }
});

test("settings hide the toolbar button for a disabled view", () => {
  state.shared["workspace.panels"] = ["files"];
  const tabs = draw(Tabs);
  expect(byId(tabs, "panel-toggle-files")).toBeDefined();
  expect(byId(tabs, "panel-toggle-changes")).toBeUndefined();
  expect(byId(tabs, "panel-toggle-browser")).toBeDefined();
});

test("the side panel header shows only the current view with its own close button at any width", () => {
  for (const width of [330, 370, 680, 900, 1200]) {
    show({ panel: true, column: true, width });
    for (const panel of ["files", "changes"]) {
      const h = header(panel);
      expect([arg(h, "h"), arg(h, "pl"), arg(h, "pr"), byId(h, "window-buttons")], `${panel} ${width}`).toEqual([43, 18, 10, undefined]);
      expect(byId(h, "panel-expand")).toBeDefined();
      expect(icons(h)).toEqual([
        width >= 1160 ? "mods/workspace-chrome/icons/heroicons/arrows-pointing-in.svg" : "mods/workspace-chrome/icons/kx/zoom.svg",
        "mods/workspace-chrome/icons/heroicons/x-mark.svg",
      ]);
      const other = panel === "files" ? "changes" : "files";
      expect(byId(h, `panel-${other}`)).toBeUndefined();
      const close = byId(h, `panel-close-${panel}`)!;
      handler(close, "on_click")({}, cx);
      expect(state.ran.pop()).toEqual(["layout.hide", { id: "panel" }]);
    }
  }
  const row = draw(TabsColumn).kids.map(mine).find((k) => arg(k!, "h") === 44)!;
  expect([arg(row, "pl"), arg(row, "pr")]).toEqual([18, 10]);
  expect(mine(row.kids.at(-1))!.kids.map((x) => arg(mine(x)!, "id"))).toEqual(["column-group", "column-new"]);
});

test("a tab bar in a block with another name keeps them", () => {
  const root = show({ panel: true });
  const work = root.children.find((n: any) => n.id === "work-area").children.find((n: any) => n.id === "work");
  work.children.find((n: any) => n.id === "tabs").id = "my-bar";
  expect(holders()).toEqual(["tabs"]);
});

test("where the system draws the buttons (macOS), no block draws any", () => {
  for (const window of [{ platform: "macos", titlebar: "none", buttons: false }, { platform: "linux", titlebar: "none", buttons: false }]) {
    state.window = window;
    for (const open of Object.values(STATES)) {
      show(open);
      expect(holders()).toEqual([]);
    }
  }
  show({});
  expect(arg(draw(Tabs), "pr")).toBe(10);
});

test("Linux with client decorations gets them in the tab bar too, with its own glyphs", () => {
  state.window = { ...WINDOWS, platform: "linux" };
  show({ column: true });
  expect(holders()).toEqual(["tabs"]);
  const buttons = byId(draw(Tabs), "window-buttons")!;
  expect(icons(buttons)).toEqual(["mods/workspace-chrome/icons/close.svg"]);
  expect(arg(byId(buttons, "close-window")!, "size")).toBe(26);
});

test("they're small: 26 px, rounded 8, 4 apart", () => {
  const row = byId(draw(Tabs), "window-buttons")!;
  expect([arg(row, "gap"), has(row, "flex_none"), has(row, "mt")]).toEqual([4, true, false]);
  for (const button of row.kids.map((b) => mine(b)!)) {
    expect([arg(button, "size"), arg(button, "rounded"), has(button, "flex_none")]).toEqual([26, 8, true]);
    expect([has(button, "w"), has(button, "rounded_tr"), has(button, "mt")]).toEqual([false, false, false]);
  }
});

test("they're quiet at rest, and only close turns red with a white icon on hover", () => {
  const strip = byId(draw(Tabs), "window-buttons")!, [min, max, close] = strip.kids.map((k) => mine(k)!);
  for (const button of [min, max, close]) expect(arg(button, "text_color")).toBe(k.text_secondary);
  for (const button of [min, max]) expect([arg(button.hover!, "bg"), arg(button.hover!, "text_color")]).toEqual([k.card, k.foreground]);
  expect([arg(close.hover!, "bg"), arg(close.hover!, "text_color")]).toEqual([k.window_close_hover, k.accent_foreground]);
  expect([k.window_close_hover.toLowerCase(), k.accent_foreground.toLowerCase()]).toEqual(["#c42b1c", "#ffffff"]);
});

test("each button keeps its press from the draggable bar, whichever button, and runs its command", () => {
  const strip = byId(draw(Tabs), "window-buttons")!, commands = ["window.minimize", "window.maximize", "window.close"];
  strip.kids.map((k) => mine(k)!).forEach((button, i) => {
    for (const side of ["left", "right"]) {
      let stopped = 0;
      handler(button, "on_mouse_down", side)({}, { stop_propagation: () => { stopped += 1; } });
      expect(stopped, side).toBe(1);
    }
    handler(button, "on_click")({}, cx);
    expect(state.ran.at(-1)?.[0]).toBe(commands[i]);
  });
});

test("the middle button shows what it will do", () => {
  const icon = (maximized: boolean) => {
    state.window = { ...WINDOWS, maximized };
    return icons(byId(draw(Tabs), "maximize")!);
  };
  expect(icon(false)).toEqual(["mods/workspace-chrome/icons/win-maximize.svg"]);
  expect(icon(true)).toEqual(["mods/workspace-chrome/icons/win-restore.svg"]);
});
