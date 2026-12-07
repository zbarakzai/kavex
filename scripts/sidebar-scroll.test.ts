import { test, expect, mock, beforeEach } from "bun:test";
import { readFileSync } from "node:fs";

// The sidebar's Spaces and Agents lists scroll, and their scrollbar is drawn over the list's
// right edge. While a list scrolls its rows stop short of the bar, so it never covers an agent's
// percent, time or badge; a list that fits keeps its full width. Their real code is drawn into
// a tree of the calls it makes, and sized through its handlers as the app would.
type El = { calls: [string, any[]][]; kids: any[]; self: any };
function make(): any {
  const el: El = { calls: [], kids: [], self: null };
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === "el") return el;
      if (k === "when") return (on: unknown, f: (s: any) => any) => (on ? f(self) : self);
      if (k === "child" || k === "trigger") return (kid: any) => (el.kids.push(kid), self);
      if (k === "children") return (kids: any[]) => (el.kids.push(...kids), self);
      if (k === "hover") return (f: (s: any) => any) => (f(make()), self);
      return (...args: any[]) => (el.calls.push([k, args]), self);
    },
  });
  el.self = self;
  return self;
}
const mine = (n: any): El | null => (n && typeof n === "object" && n.el ? n.el : null);
const all = (e: El): El[] => [e, ...e.kids.flatMap((k) => (mine(k) ? all(mine(k)!) : []))];
const arg = (e: El, name: string) => e.calls.findLast(([k]) => k === name)?.[1][0];
const byId = (root: El, id: string) => all(root).find((e) => arg(e, "id") === id)!;

const colors = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8")).colors;
let state: { spaces: any[]; agents: any[]; terminals: any[]; sidebar: number; notified: number };
mock.module("gpui-kit", () => ({ View: class {}, div: make, image: make, svg: (path: string) => make().path(path) }));
mock.module("gpui-base", () => ({ h_flex: make, v_flex: make, HoverCard: { new: (id: string) => make().id(id) } }));
mock.module("herdr", () => ({
  appHome: () => "/kavex",
  notify: () => {},
  revealTerminalNote: async () => false,
  spaces: () => state.spaces,
  agents: () => state.agents,
  machines: () => [],
  panes: () => [],
  terminals: () => state.terminals,
  focused: () => null,
  theme: () => colors,
  layout: () => ({ id: "root", children: [{ id: "sidebar", size: { px: state.sidebar } }, { id: "spaces", size: { px: 200 } }] }),
  window: () => ({ platform: "windows", active: false }),
  settings: () => ({ zoom: 1 }),
  props: () => ({}),
  shared: () => undefined,
  setShared: () => {},
  setAgentOrder: () => {},
  run: () => {},
  openOverlay: () => "overlay",
  closeOverlay: () => {},
  nextCommand: () => new Promise(() => {}),
  exec: () => new Promise(() => {}),
  hc: () => new Promise(() => {}),
  watchFolder: () => new Promise(() => {}),
  readTextFile: () => new Promise(() => {}),
  writeTextFile: async () => {},
  home: () => "/home/me",
}));
const { default: Spaces } = await import("../defaults/mods/spaces/main.js");
const { default: Agents } = await import("../defaults/mods/agents/main.js");

const cx: any = {
  notify: () => { state.notified++; },
  spawn: () => ({ cancel() {} }),
  stop_propagation: () => {},
  focus_handle: () => ({ focus: () => {}, is_focused: () => false }),
  timer: { every: () => {}, after: () => {} },
};

const space = (n: number) => ({ id: `s${n}`, name: `s${n}`, named: true, active: n === 0, machine: null, folder: "/w", status: null, tabs: [{ id: `t${n}`, name: "t", active: true }] });
const agent = (n: number) => ({ address: `a${n}`, pane: `p${n}`, space: "s0", space_name: "s0", tab: "t0", tab_index: 1, status: "idle", program: { key: "claude", name: "Claude Code" }, seq: n, focused: false });

beforeEach(() => {
  state = { spaces: Array.from({ length: 12 }, (_, i) => space(i)), agents: Array.from({ length: 12 }, (_, i) => agent(i)), terminals: [], sidebar: 230, notified: 0 };
  const store = new Map<string, string>();
  (globalThis as any).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
});

function mount(View: any) {
  const view: any = new View();
  view.init({}, cx);
  const draw = () => view.render(cx).el as El;
  return { view, draw };
}

// Each list: the scroll area, and the rows in it whose right padding clears the bar.
const LISTS = [["spaces", Spaces, "space-list", "space-rows"], ["agents", Agents, "ag-list", "ag-rows"]] as const;

for (const [name, View, list, rows] of LISTS) {
  test(`${name}: the rows always stop short of the scrollbar's 16 px lane at the list's right edge`, () => {
    const { draw } = mount(View);
    const root = draw();
    expect(byId(root, list).calls.some(([k]) => k === "overflow_y_scrollbar")).toBe(true);
    // Before any size is known, and whatever the sizes: nothing waits on a measurement.
    expect(arg(byId(root, rows), "pr")).toBe(16);
    state.spaces = state.spaces.slice(0, 1);
    state.agents = state.agents.slice(0, 1);
    expect(arg(byId(draw(), rows), "pr")).toBe(16);
  });

  test(`${name}: the narrow rail keeps its full width`, () => {
    state.sidebar = 44;
    const { draw } = mount(View);
    expect(arg(byId(draw(), rows), "pr")).toBeUndefined();
  });
}

test("agents: the rows sit in the scrolled list under their space's label, with their gap", () => {
  const { draw } = mount(Agents);
  const box = byId(draw(), "ag-rows");
  expect(arg(box, "gap")).toBe(1);
  const ids = box.kids.map((k) => arg(mine(k)!, "id"));
  expect(ids[0]).toBe("sp-s0");
  expect(ids.slice(1).sort()).toEqual(state.agents.map((a) => `ag-${a.address}`).sort());
});

test("machine headers use outline icons for the computer, server, and disclosure", () => {
  const { view, draw } = mount(Spaces);
  view.machines = [{ name: "build-box", state: "connected" }];
  view.folded.add("build-box");
  const root = draw();
  for (const [id, icon, direction] of [["local", "kx/monitor", "down"], ["build-box", "heroicons/server-stack", "right"]]) {
    const icons = all(byId(root, `machine-${id}`)).map((el) => arg(el, "path")).filter(Boolean);
    expect(icons).toEqual([icon, "heroicons/plus", `heroicons/chevron-${direction}`].map((name) => `mods/workspace-chrome/icons/${name}.svg`));
  }
});

test("the rail shows workspace and agent avatars with names in right-side tooltips", () => {
  state.sidebar = 44;
  state.spaces = [{ ...space(0), name: "Workspace alpha" }];
  state.agents = [{ ...agent(0), space_name: "Workspace alpha", focused: true, program: { name: "Claude Code", icon: "icons/claude.svg" } }];
  const spaces = mount(Spaces);
  spaces.view.shown.add("s0");
  const side = spaces.draw(), agents = mount(Agents).draw();
  const label = (node: El) => all(node).flatMap((el) => el.kids.filter((kid) => typeof kid === "string"));
  expect(byId(side, "space-new")).toBeDefined();
  expect(byId(side, "space-recent")).toBeUndefined();
  expect(byId(agents, "collapse")).toBeUndefined();
  // No section words on the rail: the letters, then a short rule, then the agents.
  expect(label(side)).toEqual(["W"]);
  expect(label(agents)).toEqual([]);
  expect(byId(agents, "agent-rail-rule")).toBeDefined();
  // The shown space's letter and the focused agent's coin step one tone off the rail, never the
  // solid white or black; the letter is the foreground.
  const letter = byId(side, "space-s0"), logo = byId(agents, "ag-a0"), coin = byId(agents, "ag-coin-a0");
  expect([arg(letter, "size"), arg(letter, "rounded"), arg(letter, "bg"), arg(letter, "text_color")]).toEqual([32, 10, colors.pill_selected, colors.foreground]);
  // Every agent is a round 26 px coin in a 32 px slot, the logo 16 px inside.
  expect([arg(logo, "size"), arg(logo, "rounded"), arg(logo, "bg")]).toEqual([32, 16, undefined]);
  expect([arg(coin, "size"), arg(coin, "rounded"), arg(coin, "bg")]).toEqual([26, 13, colors.pill_selected]);
  const glyph = coin.kids.at(-1).el;
  expect(arg(glyph, "size")).toBe(16);
  expect(glyph.calls.some(([name]: [string]) => name === "flex_none")).toBe(true);
  // The focused agent's orbit: a quiet full ring, no spinner while it doesn't work.
  const orbit = (root: El) => all(root).filter((el) => typeof arg(el, "path") === "string" && arg(el, "path").includes("icons/ring/"));
  expect(orbit(logo).map((el) => [arg(el, "path"), arg(el, "size"), arg(el, "text_color")])).toEqual([
    ["mods/workspace-chrome/icons/ring/track.svg", 32, colors.text_faint],
  ]);
  for (const [root, id, name] of [
    [side, "kavex-chrome-tooltip-space-new", "New space"],
    [side, "kavex-chrome-tooltip-space-s0", "Workspace alpha"],
    [agents, "kavex-chrome-tooltip-agent-a0", "Claude Code · Workspace alpha"],
  ] as const) {
    const tip = byId(root, id);
    expect(arg(tip, "anchor")).toBe("left_center");
    const content = mine(arg(tip, "content"))!;
    expect(arg(content, "role")).toBe("tooltip");
    // One family everywhere: the pill fill, radius 9, 12 px text, the small shadow.
    expect([arg(content, "bg"), arg(content, "rounded"), arg(content, "text_size")]).toEqual([colors.pill, 9, 12]);
    expect(content.calls.some(([k]) => k === "shadow_sm")).toBe(true);
    expect(all(content).flatMap(label)).toContain(name);
  }
});

test("on the rail, a working agent's arc turns on the orbit round its coin, and an idle one has no orbit", () => {
  state.sidebar = 44;
  state.agents = [{ ...agent(0), status: "working" }, { ...agent(1), status: "idle" }];
  const root = mount(Agents).draw();
  const orbit = (id: string) => all(byId(root, id)).filter((el) => typeof arg(el, "path") === "string" && arg(el, "path").includes("icons/ring/"));
  const working = orbit("ag-a0");
  expect(working.map((el) => [arg(el, "path"), arg(el, "size")])).toEqual([
    ["mods/workspace-chrome/icons/ring/track.svg", 32],
    ["mods/workspace-chrome/icons/ring/arc-22.svg", 32],
  ]);
  expect([arg(working[0], "text_color"), arg(working[1], "text_color"), arg(working[1], "spin")]).toEqual([colors.agent_ring_track, colors.agent_ring_arc_working, 1000]);
  expect(orbit("ag-a1")).toEqual([]);
  expect([arg(byId(root, "ag-coin-a1"), "size"), arg(byId(root, "ag-coin-a1"), "rounded"), arg(byId(root, "ag-coin-a1"), "bg")]).toEqual([26, 13, colors.pill]);
});

test("the loading ring appears only while an agent is actively working, never when idle or done", () => {
  state.sidebar = 272;
  state.agents = [
    { ...agent(0), status: "idle" },
    { ...agent(1), status: "done" },
    { ...agent(2), status: "blocked" },
    { ...agent(3), status: "working" },
    { ...agent(4), status: "working" },
    { ...agent(5), status: "blocked" },
  ];
  state.terminals = [
    { address: "a5", state: "live", status: "error" },
    { address: "sub-idle", parent: "a0", state: "live", status: "idle", name: "helper-idle", program: { key: "claude", name: "Claude Code" } },
    { address: "sub-work", parent: "a0", state: "live", status: "working", name: "helper-work", program: { key: "claude", name: "Claude Code" } },
  ];
  const { view, draw } = mount(Agents);
  const percents: Record<string, number> = { a0: 13, a1: 27, a2: 85, a3: 0, a4: 42, a5: 60, "sub-idle": 33, "sub-work": 15 };
  view.sessions.contextOf = (addr: string) => percents[addr] ?? null;
  const root = draw();

  const ringSvgs = (id: string) => all(byId(root, `logo-${id}`))
    .filter((el) => typeof arg(el, "path") === "string" && arg(el, "path").includes("icons/ring/"));

  for (const id of ["a0", "a1", "a2", "a5", "sub-idle"]) {
    expect(ringSvgs(id), `${id} should not draw a ring while inactive`).toEqual([]);
  }
  const idleWords = all(byId(root, "ag-a0")).flatMap((el) => el.kids.filter((k) => typeof k === "string"));
  expect(idleWords).toContain("13%");

  for (const id of ["a3", "a4", "sub-work"]) {
    const svgs = ringSvgs(id);
    expect(svgs.map((el) => arg(el, "path"))).toEqual([
      "mods/workspace-chrome/icons/ring/track.svg",
      "mods/workspace-chrome/icons/ring/arc-22.svg",
    ]);
    expect(arg(svgs[1], "spin")).toBe(1000);
    expect(arg(svgs[1], "text_color")).toBe(colors.agent_ring_arc_working);
  }
});
