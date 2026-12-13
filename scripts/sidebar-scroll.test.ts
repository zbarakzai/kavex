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
const mouseDown = (el: El, button: string) => el.calls.find(([k, args]) => k === "on_mouse_down" && args[0] === button)?.[1][1];

const colors = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8")).colors;
let state: { spaces: any[]; agents: any[]; terminals: any[]; sidebar: number; accent?: string; zoom?: number; notified: number };
let shared: Record<string, any>, navigation: string[];
let overlays: any[];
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
  theme: () => ({ ...colors, accent: state.accent ?? colors.accent }),
  layout: () => ({ id: "root", children: [{ id: "sidebar", size: { px: state.sidebar } }, { id: "spaces", size: { px: 200 } }] }),
  window: () => ({ platform: "windows", active: false }),
  settings: () => ({ zoom: state.zoom ?? 1 }),
  props: () => ({}),
  shared: (key: string) => shared[key],
  setShared: (key: string, value: any) => { shared[key] = value; },
  setAgentOrder: (order: string[]) => { navigation = order; },
  run: () => {},
  openOverlay: (spec: any) => { overlays.push(spec); return "overlay"; },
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
  shared = {};
  overlays = [];
  navigation = [];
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

test("expanded agent states, the sub-agent count and pins use the Kavex outline style", () => {
  const states = ["working", "idle", "done", "blocked", "failed"];
  state.agents = states.map((status, i) => ({ ...agent(i), status: status === "failed" ? "blocked" : status }));
  state.terminals = [
    { address: "a4", state: "live", status: "error" },
    { address: "child", parent: "a0", state: "live", status: "idle" },
  ];
  const { draw, view } = mount(Agents);
  const root = draw();
  const outline = (row: El, path: string) => {
    const icon = all(row).find(el => arg(el, "path") === path)!;
    expect(icon).toBeDefined();
    const asset = readFileSync(new URL("../defaults/" + path, import.meta.url), "utf8");
    expect(asset).toContain('fill="none"');
    expect(asset).not.toMatch(/fill="(?!none")/);
    expect(asset).toContain('stroke="currentColor"');
    expect(asset).toContain('stroke-width="1.9"');
    return icon;
  };
  const palette = [null, colors.status_idle_fg, colors.status_done_fg, colors.status_needs_fg, colors.status_failed_fg];
  states.forEach((status, i) => {
    if (status === "working") return;
    const icon = outline(byId(root, `meta-a${i}`), `mods/agents/icons/${status === "idle" ? "pause" : status}.svg`);
    expect(arg(icon, "text_color")).toBe(palette[i]);
  });
  for (const id of ["a1", "child"]) {
    const status = byId(root, `status-${id}`);
    expect(arg(mine(status.kids.at(-2))!, "path")).toBe("mods/agents/icons/pause.svg");
    const label = mine(status.kids.at(-1))!;
    expect(label.kids).toEqual(["Idle"]);
    expect(arg(label, "text_color")).toBe(colors.status_idle_fg);
    expect(arg(status, "on_click")).toBeUndefined();
  }
  outline(byId(root, "fold-a0"), "mods/agents/icons/sub-agents.svg");
  view.hovered = "a4";
  outline(byId(draw(), "pin-a4"), "mods/workspace-chrome/icons/kx/pin.svg");
  view.pins = ["a4"];
  outline(byId(draw(), "pin-a4"), "mods/agents/icons/unpin.svg");
});

test("working agents and workers have no status icon and clicking the time still toggles Working", () => {
  state.agents = [{ ...agent(0), status: "working", focused: true }];
  state.terminals = [{ address: "child", parent: "a0", state: "live", status: "working" }];
  const { draw } = mount(Agents);
  for (const id of ["a0", "child"]) {
    const timer = () => byId(draw(), `status-${id}`);
    expect(arg(timer(), "tooltip")).toBe("Working");
    expect(timer().kids).toHaveLength(1);
    expect(arg(timer(), "text_color")).toBe(colors.muted);
    arg(timer(), "on_click")({}, cx);
    expect(byId(timer(), `status-${id}-word`).kids).toEqual(["Working"]);
    expect(all(timer()).some(el => arg(el, "path"))).toBe(false);
    arg(timer(), "on_click")({}, cx);
    expect(timer().kids).toHaveLength(1);
  }
});

test("manual tab names win, and a long native title stays on one line with its full text on hover", () => {
  const title = "Fix the browser annotation dropdown after a refresh with several pending annotations";
  state.agents = [{ ...agent(0), title: "✳ " + title }];
  const { view, draw } = mount(Agents);
  view.sessions.contextOf = () => 42;
  const root = draw();
  const primary = byId(root, "title-a0");
  expect(primary.kids).toEqual([title]);
  expect(primary.calls.some(([method]) => method === "truncate")).toBe(true);
  expect(arg(primary, "tooltip")).toContain(title);
  mouseDown(byId(root, "ag-a0"), "right")({}, cx);
  expect(overlays.at(-1).props.title).toBe(title);
  expect(arg(byId(root, "ag-a0"), "h")).toBe(40);
  const meta = all(byId(root, "meta-a0")).flatMap(el => el.kids.filter(k => typeof k === "string"));
  expect(meta).toContain("42%");
  state.spaces[0].tabs[0] = { id: "t0", name: "My tab", named: true };
  view.sessions.titleOf = () => "Session title";
  expect(byId(draw(), "title-a0").kids).toEqual(["My tab"]);
  mouseDown(byId(draw(), "ag-a0"), "right")({}, cx);
  expect(overlays.at(-1).props.title).toBe("My tab");
  state.spaces[0].tabs[0].named = false;
  expect(byId(draw(), "title-a0").kids).toEqual(["Session title"]);
  state.sidebar = 48;
  expect(arg(byId(draw(), "ag-a0"), "accessibility_label")).toContain("Session title");
});

test("generic titles and paths never produce a numbered provider label", () => {
  state.agents = [{ ...agent(0), program: { name: "Antigravity", key: "antigravity" }, title: "agy", tab_index: 3 }];
  const { draw } = mount(Agents);
  for (const title of ["agy", "Antigravity", "/home/user/project", "Working…", "a0", ""]) {
    state.agents[0].title = title;
    const root = draw();
    expect(byId(root, "title-a0").kids).toEqual(["Untitled conversation"]);
    mouseDown(byId(root, "ag-a0"), "right")({}, cx);
    expect(overlays.at(-1).props.title).toBe("Untitled conversation");
    expect(arg(byId(root, "title-a0"), "tooltip")).toContain("Antigravity · Idle");
    expect(all(byId(root, "ag-a0")).some(el => el.kids.includes("3"))).toBe(false);
  }
  state.terminals = [{ address: "a0", report: { conversation_title: "Refine\n the sidebar" } }];
  expect(byId(draw(), "title-a0").kids).toEqual(["Refine the sidebar"]);
});

test("context and status stay together under the title at every expanded width", () => {
  state.agents = [{ ...agent(0), title: "Review spacing", status: "working" }];
  const { draw, view } = mount(Agents);
  view.sessions.contextOf = () => 38;
  for (const width of [200, 272, 480]) {
    state.sidebar = width;
    const root = draw();
    const meta = byId(root, "meta-a0");
    expect(arg(meta, "gap")).toBe(10);
    expect(meta.kids).toHaveLength(2);
    expect(meta.kids.map(kid => arg(mine(kid)!, "h"))).toEqual([16, 16]);
    expect(all(meta).some(el => arg(el, "bg") || arg(el, "w") === 1)).toBe(false);
    expect(mine(meta.kids[0])!.kids).toEqual(["38%"]);
    expect(mine(meta.kids[1])).toBe(byId(root, "status-a0"));
    expect(meta.kids.every(kid => mine(kid)!.calls.some(([method]) => method === "flex_none"))).toBe(true);
    const text = all(byId(root, "ag-a0")).flatMap(el => el.kids.filter(k => typeof k === "string"));
    expect(text).toEqual(["Review spacing", "38%", "now"]);
  }
});

test("remote agents and nested workers show secondary numbers before the final status", () => {
  state.agents = [{ ...agent(0), address: "server/a0", status: "blocked" }];
  state.terminals = [{ address: "worker", parent: "server/a0", state: "live", status: "working" }];
  const { draw, view } = mount(Agents);
  view.sessions.contextOf = () => 100;
  for (const width of [200, 320]) {
    state.sidebar = width;
    const root = draw();
    for (const id of ["server/a0", "worker"]) {
      const meta = byId(root, `meta-${id}`), status = byId(root, `status-${id}`);
      expect(mine(meta.kids.at(-1))).toBe(status);
      const icons = all(status).map(el => arg(el, "path")).filter(Boolean);
      expect(icons).toEqual(id === "worker" ? [] : ["mods/agents/icons/blocked.svg"]);
      if (width === 320) {
        expect(arg(byId(root, `context-${id}`), "text_color")).toBe(colors.muted);
        expect(arg(status, "text_color")).toBe(colors.muted);
        expect(mine(status.kids[0])).toBe(byId(root, `time-${id}`));
      }
    }
    expect(mine(byId(root, "status-server/a0").kids.at(-1))!.kids).toEqual(["Needs you"]);
  }
});

test("hover and pin controls never obscure an urgent status, and the status icon toggles its label", () => {
  state.agents = [{ ...agent(0), status: "blocked", title: "Run checks" }];
  const { draw } = mount(Agents);
  arg(byId(draw(), "ag-a0"), "on_hover")(true, cx);
  expect(byId(draw(), "pin-a0")).toBeDefined();
  expect(all(byId(draw(), "meta-a0")).some(el => el.kids.includes("Needs you"))).toBe(true);
  state.agents[0].status = "done";
  for (const open of [true, false]) {
    arg(byId(draw(), "status-a0"), "on_click")({}, cx);
    expect(Boolean(byId(draw(), "status-a0-word"))).toBe(open);
  }
});

test("pin appears before the fold control and leaves the status and context percentage in place", () => {
  state.sidebar = 272;
  state.agents = [{ ...agent(0), title: "Review the sidebar", status: "working" }];
  state.terminals = [{ address: "child", parent: "a0", name: "Check icons", state: "live", status: "idle" }];
  const { draw, view } = mount(Agents);
  view.sessions.contextOf = () => 38;
  const initial = draw();
  arg(byId(initial, "ag-a0"), "on_hover")(true, cx);
  const hover = draw();
  const ids = all(byId(hover, "ag-a0")).map(el => arg(el, "id"));
  expect(ids).toContain("pin-a0");
  expect(ids.indexOf("pin-a0")).toBeLessThan(ids.indexOf("fold-a0"));
  for (const root of [initial, hover]) {
    const meta = all(byId(root, "meta-a0"));
    expect(meta.some(el => el.kids.includes("38%"))).toBe(true);
    expect(meta.some(el => arg(el, "w") === "38%")).toBe(false);
    expect(meta.some(el => el.kids.includes("now"))).toBe(true);
  }
  arg(byId(hover, "fold-a0"), "on_click")({}, cx);
  expect(byId(draw(), "sub-child")).toBeUndefined();
});

test("the branch counts live descendants and signals hidden alerts until reopened", () => {
  state.accent = "#5ee6ff";
  state.agents = [agent(0), agent(1)];
  state.terminals = [
    { address: "child", parent: "a0", state: "live", status: "working" },
    { address: "helper", parent: "child", state: "live", status: "blocked" },
    { address: "gone", parent: "a0", state: "exited", status: "error" },
  ];
  const { draw } = mount(Agents);
  const button = () => byId(draw(), "fold-a0");
  const branch = (el: El) => all(el).find(k => arg(k, "path") === "mods/agents/icons/sub-agents.svg")!;
  const initial = button();
  expect(byId(draw(), "fold-a1")).toBeUndefined();
  expect(arg(initial, "role")).toBe("button");
  expect(arg(initial, "accessibility_label")).toBe("Collapse 2 sub-agents");
  expect(all(initial).some(k => k.kids.includes("2"))).toBe(true);
  expect(arg(branch(initial), "text_color")).toBe(state.accent);
  arg(initial, "on_key_down")({ key: "enter" }, cx);
  expect(byId(draw(), "sub-helper")).toBeUndefined();
  expect(arg(button(), "tooltip")).toBe("Expand 2 sub-agents · Needs you");
  expect(arg(branch(button()), "text_color")).toBe(colors.status_needs_fg);
  state.terminals[1].status = "error";
  expect(arg(branch(button()), "text_color")).toBe(colors.status_failed_fg);
  state.terminals[1].state = "exited";
  expect(arg(button(), "accessibility_label")).toBe("Expand 1 sub-agent");
  expect(arg(branch(button()), "text_color")).toBe(state.accent);
  arg(button(), "on_key_down")({ key: "space" }, cx);
  expect(byId(draw(), "sub-child")).toBeDefined();
  state.sidebar = 44;
  expect(button()).toBeUndefined();
});

test("nested timers follow each worker independently, including while folded", () => {
  state.agents = [{ ...agent(0), status: "working" }];
  state.terminals = [
    { address: "child", parent: "a0", state: "live", status: "working" },
    { address: "helper", parent: "child", state: "live", status: "idle" },
  ];
  const { draw, view } = mount(Agents);
  const meta = (root: El, id: string) => all(byId(root, "meta-" + id)).flatMap(el => el.kids.filter(k => typeof k === "string"));
  const first = draw();
  expect(meta(first, "child")).toContain("now");
  expect(meta(first, "helper")).toContain("now");
  const start = Date.now();
  view.changed.a0.at = start - 15 * 60000;
  view.changed.child.at = start - 7 * 60000;
  view.changed.helper.at = start - 3 * 60000;
  const next = draw();
  expect(meta(next, "a0")).toContain("15m");
  expect(meta(next, "child")).toContain("7m");
  expect(meta(next, "helper")).toContain("3m");

  view.folded.add("a0");
  state.terminals[0].status = "idle";
  draw();
  expect(view.changed.child.at).toBeGreaterThanOrEqual(start);
  view.folded.delete("a0");
  const reopened = draw();
  expect(meta(reopened, "child")).toEqual(["now", "Idle"]);
  expect(meta(reopened, "helper")).toEqual(["3m", "Idle"]);
  expect(meta(reopened, "a0")).toContain("15m");
  state.terminals[1].status = "blocked";
  const blocked = draw();
  expect(meta(blocked, "helper")).toContain("Needs you");
  expect(meta(blocked, "helper")).toContain("now");
  expect(all(byId(blocked, "meta-helper")).some(el => arg(el, "bg") || arg(el, "w") === 1)).toBe(false);
  state.sidebar = 200;
  const narrow = draw();
  expect(meta(narrow, "helper")).toContain("Needs you");
  expect(meta(narrow, "helper")).not.toContain("now");
  expect(arg(byId(narrow, "title-helper"), "tooltip")).toContain("Needs you · now");
  expect(arg(byId(narrow, "status-helper"), "tooltip")).toBe("Needs you · now");
});

function sortableAgents() {
  shared["agents.sort"] = "grouped";
  state.agents = [agent(0), agent(1), ...[2, 3].map(i => ({ ...agent(i), space: "s1", space_name: "Remote" }))];
  state.terminals = [
    ...state.agents.map(a => ({ ...a, state: "live" })),
    { address: "child", parent: "a1", state: "live", status: "working" },
    { address: "helper", parent: "child", state: "live", status: "idle" },
  ];
  const { draw, view } = mount(Agents);
  const ids = () => byId(draw(), "ag-rows").kids.map(k => arg(mine(k)!, "id"));
  const timers: (() => void)[] = [];
  const clock = { ...cx, timer: { ...cx.timer, after(ms: number, fn: (cx: any) => void) {
    expect(ms).toBe(170);
    timers.push(() => fn(clock));
  } } };
  const settle = () => { while (timers.length) timers.shift()!(); };
  const tops = new Map<string, number>();
  const send = (id: string, event: string, offset = 12, x = 80) => {
    const root = draw(), list = byId(root, "ag-rows");
    const down = event === "on_mouse_down";
    if (down) {
      let y = 0;
      for (const kid of list.kids) {
        const el = mine(kid)!;
        y += arg(el, "mt") ?? 0;
        tops.set(arg(el, "id"), y);
        y += arg(el, "h") + arg(list, "gap");
      }
    }
    const handler = down ? mouseDown(byId(root, id), "left") : list.calls.find(([key]) => key === event)![1].at(-1);
    const y = tops.get(id)! + offset;
    const zoom = state.zoom ?? 1;
    handler({ position: { x, y: 100 + y * zoom }, local_position: { x, y: (down ? offset : y) * zoom } }, clock);
  };
  const drag = (from: string, to: string) => {
    send(from, "on_mouse_down");
    send(to, "on_mouse_move");
    const over = draw();
    send(to, "on_mouse_up");
    settle();
    return over;
  };
  return { view, draw, ids, send, drag, settle, clock };
}

test("right-click targets just the pinned agent's tab, independent of focus and tab picks", () => {
  const { view, draw } = sortableAgents();
  state.agents[2].tab = "remote/t2";
  view.sessions.titleOf = () => "Remote task";
  view.setPins(["a2"]);
  shared["tabs.picked"] = ["t0", "t1"];
  const root = draw(), row = byId(root, "ag-a2");
  expect(mouseDown(row, "left")).toBeUndefined();
  mouseDown(row, "right")({}, cx);
  expect(overlays).toEqual([expect.objectContaining({ mod: "tab-menu", kind: "popup",
    props: { agent: true, tabs: ["remote/t2"], space: "s1", title: "Remote task" } })]);
  expect(shared["tabs.picked"]).toEqual(["t0", "t1"]);
  expect(view.drag).toBeFalsy();
  state.sidebar = 44;
  expect(mouseDown(byId(draw(), "ag-a2"), "right")).toBeUndefined();
});

test("nested rows have independent context menus and styles that follow the worker across folds and drags", () => {
  const { view, draw, drag } = sortableAgents();
  const child = state.terminals.find(t => t.address === "child");
  child.created_ms = 23;
  child.name = "Original";
  shared["tab.colors"] = { t0: "blue" };
  shared["agents.workers"] = { "child:23": { name: "Review", color: "peach" } };
  for (const [id, worker, title] of [["child", "child:23", "Review"], ["helper", "helper:", "helper"]]) {
    const row = byId(draw(), "sub-" + id);
    expect(mouseDown(row, "left")).toBeUndefined();
    mouseDown(row, "right")({}, cx);
    expect(overlays.at(-1)).toEqual(expect.objectContaining({ mod: "tab-menu", kind: "popup", props: { agent: true, worker, title } }));
  }
  expect(view.drag).toBeFalsy();
  view.folded.add("a1");
  expect(byId(draw(), "sub-child")).toBeUndefined();
  view.folded.delete("a1");
  drag("ag-a1", "ag-a0");
  const root = draw();
  expect(byId(root, "title-child").kids).toEqual(["Review"]);
  expect(all(byId(root, "sub-child")).some(el => arg(el, "bg") === colors.group_peach + "24")).toBe(true);
  expect(all(byId(root, "sub-helper")).some(el => arg(el, "bg") === colors.group_peach + "24")).toBe(false);
  expect(arg(byId(root, "ag-a1"), "bg")).toBe(colors.group_blue_tint);
  child.created_ms = 24;
  expect(byId(draw(), "title-child").kids).toEqual(["Original"]);
  expect(shared["agents.workers"]).toEqual({});
});

test("workers on disconnected machines keep their own names and colors until that machine reports", () => {
  const { draw } = sortableAgents();
  const saved = { "remote/t1:12": { name: "Checks", color: "cyan" } };
  shared["agents.workers"] = saved;
  draw();
  expect(shared["agents.workers"]).toEqual(saved);
  state.terminals.push({ address: "remote/t2", state: "live" });
  draw();
  expect(shared["agents.workers"]).toEqual({});
});

test("agent backgrounds follow tab colors, group fills, explicit clears and focus", () => {
  state.agents = [{ ...agent(0), focused: true }, agent(1), { ...agent(2), tab: "t1" }];
  const { draw } = mount(Agents);
  const backgrounds = () => {
    const root = draw();
    return state.agents.map(a => arg(byId(root, `ag-${a.address}`), "bg"));
  };
  expect(backgrounds()).toEqual([colors.selected, undefined, undefined]);
  shared["tab.groups"] = { code: { tabs: ["t0", "t1"], color: "teal", fill: true } };
  expect(backgrounds()).toEqual([colors.group_teal_row, colors.group_teal_tint, colors.group_teal_tint]);
  shared["tab.colors"] = { t0: "lilac", t1: "none" };
  expect(backgrounds()).toEqual([colors.group_lilac + "42", colors.group_lilac + "24", undefined]);
  shared["tab.colors"] = { t0: "none", t1: "violet" };
  expect(backgrounds()).toEqual([colors.selected, undefined, colors.group_rose_tint]);
});

test("a drag reorders one space, carries descendants and updates navigation and saved manual order", () => {
  const { ids, draw, drag } = sortableAgents();
  const original = ids();
  expect(all(draw()).some(el => arg(el, "on_mouse_move"))).toBe(false);
  expect(mouseDown(byId(draw(), "sub-child"), "left")).toBeUndefined();
  const over = drag("ag-a0", "sub-child");
  const lifted = byId(over, "agent-drag-1");
  expect(byId(lifted, "ag-a0")).toBeDefined();
  expect(lifted.calls.some(([key]) => key === "shadow_md")).toBe(true);
  for (const id of ["ag-a1", "sub-child", "sub-helper"]) {
    const row = byId(over, id);
    expect(arg(row, "top")).toBe(-41);
    expect(arg(row, "spring")).toBe("top");
  }
  expect(shared["agents.sort"]).toBe("manual");
  expect(ids()).toEqual(["sp-s0", "ag-a1", "sub-child", "sub-helper", "ag-a0", "sp-s1", "ag-a2", "ag-a3"]);
  expect(navigation).toEqual(["a1", "a0", "a2", "a3"]);
  shared["agents.sort"] = "grouped";
  expect(ids()).toEqual(original);
  shared["agents.sort"] = "manual";
  state.agents.push({ ...agent(4), status: "blocked" });
  mount(Agents).draw();
  expect(navigation).toEqual(["a1", "a0", "a4", "a2", "a3"]);
});

test("the lifted tree tracks the grab point and settles before the saved order changes", () => {
  state.zoom = 1.5;
  const { draw, send, settle, ids } = sortableAgents();
  const spring = (el: El) => el.calls.find(([key]) => key === "spring")![1];
  send("ag-a1", "on_mouse_down");
  send("ag-a0", "on_mouse_move", 24);
  const frame = draw(), lifted = byId(frame, "agent-drag-1");
  expect(lifted.kids.map(k => arg(mine(k)!, "id"))).toEqual(["ag-a1", "sub-child", "sub-helper"]);
  expect(arg(lifted, "top")).toBe(37);
  expect(spring(lifted)).toEqual(["top", { response: 0 }]);
  expect(arg(byId(frame, "ag-a0"), "top")).toBe(123);
  expect(spring(byId(frame, "ag-a0"))).toEqual(["top", { response: 150, damping: 1 }]);
  send("ag-a0", "on_mouse_up", 24);
  const landing = byId(draw(), "agent-drag-1");
  expect(arg(landing, "top")).toBe(25);
  expect(spring(landing)).toEqual(["top", { response: 170, damping: 0.82 }]);
  expect(shared["agents.order"]).toBeUndefined();
  settle();
  expect(ids().slice(1, 5)).toEqual(["ag-a1", "sub-child", "sub-helper", "ag-a0"]);
});

test("dragging an expanded parent over Docs never paints its children over that space", () => {
  const { draw, send, ids, settle } = sortableAgents();
  state.agents.splice(0, 2, agent(1), agent(0), agent(4));
  const before = ids();
  send("ag-a1", "on_mouse_down");
  send("ag-a4", "on_mouse_move");
  send("sp-s1", "on_mouse_move");
  const frame = draw(), lifted = byId(frame, "agent-drag-1");
  const bottom = arg(lifted, "top") + 3 * 40 + 2;
  expect(bottom).toBeLessThanOrEqual(25 + 5 * 40 + 4);
  expect(arg(lifted, "opacity") ?? 1).toBe(1);
  expect(arg(byId(frame, "ag-a0"), "top")).toBe(0);
  send("ag-a2", "on_mouse_up");
  settle();
  expect(ids()).toEqual(before);
  expect(shared["agents.order"]).toBeUndefined();
});

test("the gap follows direction changes across uneven rows and closes on an invalid drop", () => {
  const { draw, send, settle } = sortableAgents();
  state.agents.push(agent(4));
  send("ag-a0", "on_mouse_down");
  send("ag-a4", "on_mouse_move");
  expect(arg(byId(draw(), "ag-a4"), "top")).toBe(-41);
  send("sub-helper", "on_mouse_move");
  expect(arg(byId(draw(), "ag-a4"), "top")).toBe(0);
  expect(arg(byId(draw(), "ag-a1"), "top")).toBe(-41);
  send("ag-a2", "on_mouse_move");
  expect(arg(byId(draw(), "ag-a1"), "top")).toBe(0);
  expect(arg(byId(draw(), "agent-drag-1"), "top")).toBe(25);
  send("ag-a2", "on_mouse_up");
  expect(arg(byId(draw(), "agent-drag-1"), "top")).toBe(25);
  settle();
  expect(shared["agents.order"]).toBeUndefined();
});

test("space headers can land on another space or its children, even with a folded group", () => {
  const { drag, ids, view } = sortableAgents();
  view.folded.add("sp-s1");
  drag("sp-s1", "sub-helper");
  expect(ids()).toEqual(["sp-s1", "sp-s0", "ag-a0", "ag-a1", "sub-child", "sub-helper"]);
  expect(navigation).toEqual(["a2", "a3", "a0", "a1"]);
  view.folded.clear();
  expect(ids().slice(0, 3)).toEqual(["sp-s1", "ag-a2", "ag-a3"]);
  shared["agents.scope"] = "space";
  drag("ag-a0", "ag-a1");
  expect(ids()).toEqual(["sp-s0", "ag-a1", "sub-child", "sub-helper", "ag-a0"]);
  expect(navigation).toEqual(["a1", "a0"]);
  shared["agents.scope"] = "all";
  expect(ids().slice(0, 3)).toEqual(["sp-s1", "ag-a2", "ag-a3"]);
  expect(navigation).toEqual(["a2", "a3", "a1", "a0"]);
  const frame = drag("sp-s1", "sp-s0");
  const lifted = byId(frame, "agent-drag-3");
  expect(lifted.kids.map(k => arg(mine(k)!, "id"))).toEqual(["sp-s1", "ag-a2", "ag-a3"]);
  expect(ids()[0]).toBe("sp-s0");
});

test("dragging a tall space onto a folded middle heading never skips to the last space", () => {
  const { view, ids, drag } = sortableAgents();
  state.agents.push({ ...agent(4), space: "s2", space_name: "Third" });
  view.folded.add("sp-s1");
  drag("sp-s0", "sp-s1");
  expect(ids().filter(id => id.startsWith("sp-"))).toEqual(["sp-s1", "sp-s0", "sp-s2"]);
  drag("sp-s0", "sp-s1");
  expect(ids().filter(id => id.startsWith("sp-"))).toEqual(["sp-s0", "sp-s1", "sp-s2"]);
});

test("scrolling at a fixed pointer updates the gap at both limits and the scrollbar rejects drops", () => {
  const { draw, send, settle, clock } = sortableAgents();
  send("sp-s0", "on_mouse_down");
  const viewport = { x: 0, y: 100, width: 230, height: 148 };
  arg(byId(draw(), "ag-viewport"), "on_mouse_move")({ bounds: viewport }, clock);
  send("sp-s0", "on_mouse_move", 22);
  const wheel = (top: number, delta: number) => arg(byId(draw(), "ag-rows"), "on_scroll_wheel")({
    bounds: { ...viewport, y: top, height: 302 }, delta: { x: 0, y: delta },
  }, clock);
  wheel(100, -500);
  expect(arg(byId(draw(), "agent-drag-1"), "top")).toBe(114);
  wheel(-54, 500);
  expect(arg(byId(draw(), "agent-drag-1"), "top")).toBe(10);
  send("sp-s1", "on_mouse_move");
  send("sp-s1", "on_mouse_up", 12, 225);
  settle();
  expect(shared["agents.order"]).toBeUndefined();
});

test("the first filtered drag in a later space leaves earlier spaces in place", () => {
  const { drag, ids, draw } = sortableAgents();
  state.spaces[0].active = false;
  state.spaces[1].active = true;
  shared["agents.scope"] = "space";
  expect(arg(byId(draw(), "sp-s1"), "on_mouse_down")).toBeUndefined();
  drag("ag-a3", "ag-a2");
  expect(ids()).toEqual(["sp-s1", "ag-a3", "ag-a2"]);
  shared["agents.scope"] = "all";
  expect(ids()[0]).toBe("sp-s0");
  expect(navigation).toEqual(["a0", "a1", "a3", "a2"]);
});

test("invalid drops, short presses and leaving the list never switch sort or move agents", () => {
  const { drag, ids, draw, send, clock, settle } = sortableAgents();
  const before = ids();
  drag("ag-a0", "ag-a2");
  drag("ag-a2", "sp-s0");
  drag("ag-a1", "sub-child");
  send("ag-a0", "on_mouse_down", 39);
  send("ag-a1", "on_mouse_up", 1);
  send("ag-a0", "on_mouse_down");
  send("ag-a1", "on_mouse_move");
  arg(byId(draw(), "ag-viewport"), "on_hover")(false, clock);
  send("ag-a1", "on_mouse_up");
  settle();
  expect(ids()).toEqual(before);
  expect(shared["agents.sort"]).toBe("grouped");
  expect(shared["agents.order"]).toBeUndefined();
  state.sidebar = 48;
  expect(arg(byId(draw(), "ag-a1"), "on_mouse_down")).toBeUndefined();
});

test("a worker exiting during the drop cancels the pending reorder", () => {
  const { draw, send, settle, ids } = sortableAgents();
  send("ag-a0", "on_mouse_down");
  send("sub-child", "on_mouse_move");
  send("sub-child", "on_mouse_up");
  expect(byId(draw(), "agent-drag-1")).toBeDefined();
  state.terminals.pop();
  expect(ids().slice(1, 4)).toEqual(["ag-a0", "ag-a1", "sub-child"]);
  settle();
  expect(shared["agents.order"]).toBeUndefined();
});

test("a priority change during a drag does not move the target under the pointer", () => {
  const { ids, send, settle } = sortableAgents();
  shared["agents.sort"] = "priority";
  const before = ids();
  send("ag-a0", "on_mouse_down");
  state.agents[2].status = "blocked";
  expect(ids()).toEqual(before);
  send("ag-a1", "on_mouse_move");
  send("ag-a1", "on_mouse_up");
  settle();
  expect(ids()[0]).toBe("sp-s0");
  expect(navigation.slice(0, 2)).toEqual(["a0", "a1"]);
});

test("pins stay at the top and can only swap with pins from their own space", () => {
  const { ids, drag, view, draw } = sortableAgents();
  view.setPins(["a0", "a2", "a1"]);
  expect(arg(byId(draw(), "pinned"), "on_mouse_down")).toBeUndefined();
  drag("ag-a0", "ag-a2");
  expect(mouseDown(byId(draw(), "ag-a2"), "left")).toBeUndefined();
  expect(view.pins).toEqual(["a0", "a2", "a1"]);
  drag("ag-a0", "ag-a1");
  expect(view.pins).toEqual(["a1", "a2", "a0"]);
  expect(ids().slice(0, 2)).toEqual(["pinned", "ag-a1"]);
});
