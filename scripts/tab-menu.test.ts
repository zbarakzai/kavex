import { test, expect, mock, beforeEach } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

// The real menu with recording fakes: what each press changes in shared state.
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

let state: { shared: Record<string, any>; props: any; layout?: any; closed: string[]; ran: [string, any][]; moved: any[]; input: any };
const file = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8"));
const colors = { background: file.background, ...file.colors };
let overlays: any[], terminals: any[], panes: any[];
const InputState = {
  new: ({ value }: { value: string }) => {
    const on: Record<string, (event: unknown, context: any) => void> = {};
    state.input = {
      text: value, on: (name: string, f: typeof on[string]) => { on[name] = f; }, fire: (name: string) => on[name]?.({}, cx),
      value: () => state.input.text, focus: () => {},
      set_selected_range: (range: { start: number; end: number }) => { state.input.selection = range; },
    };
    return state.input;
  },
};
const icon = (path: string) => { const s = make(); s.el.calls.push(["path", [path]]); return s; };
mock.module("gpui-kit", () => ({ View: class {}, div: make, svg: icon, image: make }));
mock.module("gpui-base", () => ({ h_flex: make, v_flex: make, InputState, Input: { new: make } }));
mock.module("herdr", () => ({
  run: (name: string, args: any) => { state.ran.push([name, args]); if (name === "tab.move") state.moved.push(args); },
  props: () => state.props,
  closeOverlay: (id: string) => void state.closed.push(id),
  openOverlay: (spec: any) => { overlays.push(spec); return "overlay"; },
  terminals: () => terminals,
  panes: () => panes,
  theme: () => colors,
  keys: () => [],
  window: () => ({ platform: "linux" }),
  spaces: () => [{ id: "s", active: true, tabs: ["a", "b", "c"].map((id, i) => ({ id, name: String(i + 1) })) }],
  shared: (k: string) => state.shared[k],
  setShared: (k: string, v: any) => { state.shared[k] = v; },
  layout: () => state.layout,
}));
const { default: TabMenu } = await import("../defaults/mods/tab-menu/main.js");
const { default: Prompt } = await import("../defaults/mods/prompt/main.js");

const cx: any = { notify: () => {}, focus_handle: () => ({ focus: () => {} }), timer: { after: () => {} } };
const open = (props: any) => {
  state.props = { overlay: "ov", ...props };
  const view: any = new TabMenu();
  view.init({}, cx);
  return { view, draw: () => view.render(cx).el as El };
};
const openPrompt = (props: any) => {
  state.props = { ...props, overlay: "rename" };
  const prompt = new Prompt();
  prompt.init({}, cx);
  expect(state.input.selection).toEqual({ start: 0, end: state.input.text.length });
  return prompt;
};
const editName = (text: string) => {
  state.input.text = text;
  state.input.fire("change");
};
const click = (root: El, id: string) => handler(byId(root, id)!, "on_click")({}, cx);
const rowNamed = (root: El, name: string) => all(root).find((e) => String(arg(e, "id")).startsWith("tm-") && words(e).includes(name))!;
const ringOf = (root: El, id: string) => arg(byId(root, id)!, "border_color");

const GROUP = { name: "auth", color: "blue", folded: false, tabs: ["b"] };
beforeEach(() => {
  overlays = [];
  terminals = [];
  panes = [];
  state = { shared: { "tab.groups": { auth: GROUP } }, props: {}, closed: [], ran: [], moved: [], input: null };
});

test("a parked worker can be colored, renamed, reset and cleared without touching the parent or sibling", () => {
  const worker = "remote/t7:42", spec = { agent: true, worker, title: "Check Escape handling" };
  terminals = [{ address: "remote/t7", state: "live", created_ms: 42 }];
  state.shared["tab.colors"] = { a: "blue" };
  const sibling = { "remote/t8:43": { name: "Sibling", color: "lime" } };
  state.shared["agents.workers"] = sibling;
  const { draw } = open(spec);
  expect(words(draw())).toEqual(["Rename"]);
  click(draw(), "color-lilac");
  expect(ringOf(draw(), "color-lilac")).toBe(colors.foreground);
  const rename = (name: string, save = true) => {
    click(open(spec).draw(), "tm-0");
    const dialog = overlays.at(-1);
    expect(dialog.mod).toBe("prompt");
    expect(dialog.props.worker).toBe(worker);
    const prompt = openPrompt(dialog.props);
    const initial = state.input.text;
    editName(name);
    if (save) state.input.fire("submit");
    else prompt.key({ key: "escape" }, { stop_propagation() {} });
    return initial;
  };
  expect(rename(spec.title)).toBe(spec.title);
  expect(state.shared["agents.workers"][worker]).toEqual({ color: "lilac" });
  expect(rename("  Local review  ")).toBe(spec.title);
  expect(rename("Discard", false)).toBe("Local review");
  expect(state.shared["agents.workers"]).toEqual({ ...sibling, [worker]: { color: "lilac", name: "Local review" } });
  click(open(spec).draw(), "color-none");
  expect(state.shared["agents.workers"][worker]).toEqual({ name: "Local review" });
  rename("   ");
  expect(state.shared["agents.workers"]).toEqual(sibling);
  expect(state.shared["tab.colors"]).toEqual({ a: "blue" });
  expect(state.ran).toEqual([]);
});

test("an open worker menu can't write to a replacement at the same address", () => {
  terminals = [{ address: "t7", state: "live", created_ms: 22 }];
  const { draw } = open({ agent: true, worker: "t7:21" });
  click(draw(), "color-peach");
  expect(state.shared["agents.workers"]).toBeUndefined();
  expect(state.shared["tab.colors"]).toBeUndefined();
});

test("a color on a tab fills that tab and moves nothing", () => {
  const { draw } = open({ tabs: ["a"], space: "s" });
  click(draw(), "color-violet");
  expect(state.shared["tab.colors"]).toEqual({ a: "violet" });
  expect(state.shared["tab.groups"]).toEqual({ auth: GROUP });
  expect(state.closed).toEqual([]);
  expect(ringOf(draw(), "color-violet")).toBe(colors.foreground);
  expect(ringOf(draw(), "color-blue")).toBe(`${colors.surface}00`);
});

test("agents, terminal tabs and groups share one row of eight colors and a clear button", () => {
  const palette = ["blue", "cyan", "teal", "lime", "peach", "coral", "rose", "lilac"];
  for (const asked of [{ tabs: ["a"] }, { tabs: ["a"], agent: true }, { group: "auth" }]) {
    const { draw } = open(asked);
    const row = all(draw()).find(e => arg(e, "accessibility_label") === (asked.group ? "Group color" : "Tab color"))!;
    const dots = row.kids.map(k => mine(k)!);
    expect(dots.map(el => arg(el, "tooltip"))).toEqual([...palette.map(c => c[0].toUpperCase() + c.slice(1)), "No color"]);
    expect(dots.reduce((w, dot) => w + arg(dot, "size"), 0) + arg(row, "gap") * (dots.length - 1)).toBeLessThanOrEqual(270 - 14);
    for (const [i, name] of palette.entries()) {
      const id = name === "rose" ? "color-violet" : "color-" + name;
      expect(arg(dots[i], "id")).toBe(id);
      expect(arg(mine(dots[i].kids[0])!, "bg")).toBe(colors["group_" + name]);
      click(draw(), id);
      expect(ringOf(draw(), id)).toBe(colors.foreground);
    }
  }
});

test("an agent's menu offers only its own tab color and Rename, even with multiple tabs picked", () => {
  state.shared["tabs.picked"] = ["a", "b"];
  state.shared["tab.colors"] = { a: "blue" };
  const title = "Check 🔎 keyboard shortcuts";
  const { draw } = open({ agent: true, tabs: ["remote/t"], space: "remote/s", title });
  expect(words(draw())).toEqual(["Rename"]);
  click(draw(), "color-lilac");
  expect(state.shared["tab.colors"]).toEqual({ a: "blue", "remote/t": "lilac" });
  expect(state.closed).toEqual([]);
  expect(state.ran).toEqual([]);
  click(draw(), "color-none");
  expect(state.shared["tab.colors"]).toEqual({ a: "blue" });
  click(draw(), "tm-0");
  expect(state.closed).toEqual(["ov"]);
  const dialog = overlays.at(-1);
  openPrompt(dialog.props);
  expect(state.input.text).toBe(title);
  state.input.fire("submit");
  expect(state.closed).toEqual(["ov", "rename"]);
  expect(state.ran).toEqual([]);
  openPrompt(dialog.props);
  editName(state.input.text + " on macOS");
  state.input.fire("submit");
  expect(state.ran).toEqual([["tab.rename", { id: "remote/t", name: title + " on macOS" }]]);
  expect(state.shared["tabs.picked"]).toEqual(["a", "b"]);
});

test("terminal Rename selects the full agent title and keeps receiving updates after an unchanged save", () => {
  const command = { name: "tab.rename", args: { id: "b" } };
  panes = [{ tab: "b", terminal: "t1", status: "idle", title: "✳ Review keyboard shortcuts" }];
  openPrompt({ command, value: "" });
  expect(state.input.text).toBe("Review keyboard shortcuts");
  state.input.fire("submit");
  expect(state.ran).toEqual([]);
  terminals = [{ address: "t1", report: { conversation_title: "Shortcut fixes" } }];
  openPrompt({ command, value: "" });
  expect(state.input.text).toBe("Shortcut fixes");
  editName("Ship shortcut fixes");
  state.input.fire("submit");
  expect(state.ran).toEqual([["tab.rename", { id: "b", name: "Ship shortcut fixes" }]]);
});

test("a numbered tab starts selected, stays automatic on unchanged save and accepts a new name or reset", () => {
  const command = { name: "tab.rename", args: { id: "b" } };
  click(open({ tabs: ["b"], space: "s" }).draw(), "tm-0");
  expect(state.ran.pop()).toEqual([command.name, command.args]);
  openPrompt({ command, value: "" });
  expect(state.input.text).toBe("2");
  state.input.fire("submit");
  expect(state.ran).toEqual([]);
  openPrompt({ command, value: "" });
  editName("Run checks");
  state.input.fire("submit");
  expect(state.ran.pop()).toEqual(["tab.rename", { id: "b", name: "Run checks" }]);
  openPrompt({ command, value: "Run checks" });
  expect(state.input.text).toBe("Run checks");
  editName("");
  state.input.fire("submit");
  expect(state.ran.pop()).toEqual(["tab.rename", { id: "b", name: "" }]);
});

test("Enter and Space on a swatch apply only the color, even when Rename is highlighted", () => {
  const { draw } = open({ agent: true, tabs: ["b"], space: "s" });
  handler(draw(), "on_key_down")({ key: "down" }, cx);
  for (const [key, id] of [["enter", "cyan"], ["space", "peach"]]) {
    let stopped = false;
    handler(byId(draw(), "color-" + id)!, "on_key_down")({ key }, { ...cx, stop_propagation: () => { stopped = true; } });
    expect(stopped).toBe(true);
    expect(state.shared["tab.colors"]).toEqual({ b: id });
  }
  expect(state.closed).toEqual([]);
  expect(state.ran).toEqual([]);
});

test("none takes the color off, and picked tabs change together", () => {
  state.shared["tab.colors"] = { a: "blue", b: "teal" };
  const { draw } = open({ tabs: ["a", "b"], space: "s" });
  expect(all(draw()).some(el => arg(el, "accessibility_label") === "Tab colors")).toBe(true);
  expect(ringOf(draw(), "color-none")).toBe(`${colors.surface}00`);
  click(draw(), "color-none");
  expect(state.shared["tab.colors"]).toEqual({});
  expect(ringOf(draw(), "color-none")).toBe(colors.foreground);
});

test("a new group changes nothing until it's created", () => {
  const { draw } = open({ tabs: ["b"], make: true, space: "s" });
  state.input.text = "ship";
  click(draw(), "color-teal");
  expect(state.shared["tab.groups"]).toEqual({ auth: GROUP });
  expect(ringOf(draw(), "color-teal")).toBe(colors.foreground);

  click(rowNamed(draw(), "Create group"), "tm-0");
  const groups = Object.values(state.shared["tab.groups"]) as any[];
  expect(groups).toEqual([{ name: "ship", color: "teal", fill: true, folded: false, tabs: ["b"] }]);
  expect(state.closed).toEqual(["ov"]);
});

test("with tabs on the right a new group's section comes first among the groups", () => {
  state.shared["tabs.placement"] = "right";
  state.layout = { children: [{ id: "tabs-column", content: { mod: "tabs-column" } }] };
  const { draw } = open({ tabs: ["c"], make: true, space: "s" });
  click(rowNamed(draw(), "Create group"), "tm-0");
  expect(state.moved).toEqual([{ id: "c", index: 2 }]);
  expect(state.shared["tabs.hold"]).toBeGreaterThan(Date.now());
});

test("on the bar a new group moves no tab with a saved right placement", () => {
  state.shared["tabs.placement"] = "right";
  const { draw } = open({ tabs: ["c"], make: true, space: "s" });
  click(rowNamed(draw(), "Create group"), "tm-0");
  expect(state.moved).toEqual([]);
  expect(state.shared["tabs.hold"]).toBeUndefined();
});

test("closing a draft leaves everything as it was", () => {
  state.shared["tabs.picked"] = ["a", "c"];
  open({ tabs: ["a", "c"], make: true, space: "s", from: "column-group" }).view.close();
  expect(state.shared["tab.groups"]).toEqual({ auth: GROUP });
  expect(state.shared["tabs.picked"]).toEqual(["a", "c"]);
  expect(state.shared["popup.closed"].from).toBe("column-group");
});

test("Enter in the name creates the group too, and clears the picks", () => {
  state.shared["tabs.picked"] = ["a", "c"];
  const { draw } = open({ tabs: ["a", "c"], make: true, space: "s" });
  expect(words(draw())).toContain("Create group");
  state.input.fire("submit");
  expect(Object.values(state.shared["tab.groups"]).map((g: any) => g.tabs)).toEqual([["b"], ["a", "c"]]);
  expect(state.shared["tabs.picked"]).toEqual([]);
});

test("the menu's New group drafts in place, it doesn't move the tab", () => {
  const { draw } = open({ tabs: ["b"], space: "s" });
  click(rowNamed(draw(), "New group"), "tm-1");
  expect(state.shared["tab.groups"]).toEqual({ auth: GROUP });
  expect(words(draw())).toContain("Create group");
});

test("a new group's tabs stay clear unless a color is picked, and none is shown as chosen", () => {
  const { draw } = open({ tabs: ["a"], make: true, space: "s" });
  expect(ringOf(draw(), "color-none")).toBe(colors.foreground);
  state.input.fire("submit");
  const made = (Object.values(state.shared["tab.groups"]) as any[]).find((g) => g.tabs.includes("a"));
  expect(made.fill).toBe(false);
  expect(made.color).toBe("violet");
});

test("a group's color applies live, and none clears its tabs but keeps its name's color", () => {
  const { draw } = open({ group: "auth" });
  expect(ringOf(draw(), "color-none")).toBe(colors.foreground);
  click(draw(), "color-violet");
  expect(state.shared["tab.groups"].auth).toEqual({ ...GROUP, color: "violet", fill: true });
  expect(ringOf(draw(), "color-violet")).toBe(colors.foreground);
  click(draw(), "color-none");
  expect(state.shared["tab.groups"].auth).toEqual({ ...GROUP, color: "violet", fill: false });
  expect(all(draw()).some(el => arg(el, "accessibility_label") === "Group color")).toBe(true);
});

test("none on a tab in a filled group keeps that tab clear, and shows as chosen", () => {
  state.shared["tab.groups"] = { auth: { ...GROUP, fill: true } };
  const { draw } = open({ tabs: ["b"], space: "s" });
  expect(ringOf(draw(), "color-blue")).toBe(colors.foreground);
  click(draw(), "color-none");
  expect(state.shared["tab.colors"]).toEqual({ b: "none" });
  expect(ringOf(draw(), "color-none")).toBe(colors.foreground);
});

test("a popup opened with no button says nothing as it goes", () => {
  open({ tabs: ["a"], space: "s" }).view.close();
  expect(state.shared["popup.closed"]).toBeUndefined();
});

test("no color is the crossed-out circle, in both menus", () => {
  for (const asked of [{ tabs: ["a"], space: "s" }, { group: "auth" }, { tabs: ["a"], make: true, space: "s" }]) {
    const mark = all(byId(open(asked).draw(), "color-none")!).find((e) => arg(e, "path"))!;
    const dot = all(byId(open(asked).draw(), "color-none")!).find((e) => arg(e, "size") === 16)!;
    expect([arg(mark, "path"), arg(mark, "text_color")]).toEqual(["mods/workspace-chrome/icons/no-color.svg", colors.muted]);
    expect([arg(dot, "bg"), arg(dot, "size"), arg(dot, "rounded")]).toEqual([undefined, 16, 8]);
  }
  expect(existsSync(new URL("../defaults/mods/workspace-chrome/icons/no-color.svg", import.meta.url))).toBe(true);
});
