import { beforeEach, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";

const mainLayout = JSON.parse(readFileSync(new URL("../defaults/layouts/main.json", import.meta.url), "utf8"));
const kavexTheme = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8")).colors;

function findNode(node: any, id: string): any {
  if (!node || typeof node !== "object") return null;
  if (node.id === id) return node;
  for (const child of node.children ?? []) {
    const hit = findNode(child, id);
    if (hit) return hit;
  }
  return null;
}

type El = { calls: [string, any[]][]; kids: any[]; self: any };
const element = (): any => {
  const el: El = { calls: [], kids: [], self: null };
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === "el") return el;
      if (k === "when") return (on: unknown, f: (s: any) => any) => (on ? f(self) : self);
      if (k === "child" || k === "trigger") return (kid: any) => (el.kids.push(kid), self);
      if (k === "children") return (kids: any[]) => (el.kids.push(...kids), self);
      if (k === "hover") return (f: (s: any) => any) => (f(element()), self);
      return (...args: any[]) => (el.calls.push([k, args]), self);
    },
  });
  el.self = self;
  return self;
};
const mine = (n: any): El | null => (n && typeof n === "object" && n.el ? n.el : null);
const all = (e: El): El[] => [e, ...e.kids.flatMap((k) => (mine(k) ? all(mine(k)!) : []))];
const arg = (e: El, name: string) => e.calls.findLast(([k]) => k === name)?.[1][0];
const has = (e: El, name: string) => e.calls.some(([k]) => k === name);
const byId = (root: El, id: string) => all(root).find((e) => arg(e, "id") === id);
const words = (root: El) => all(root).flatMap((e) => e.kids.filter((k) => typeof k === "string"));

let currentLayout: any = null;
let commands: [string, any][] = [];
let widths: number[] = [];

mock.module("gpui-kit", () => ({ View: class {}, div: element, image: element, svg: (path: string) => element().path(path) }));
mock.module("gpui-base", () => ({
  h_flex: element,
  v_flex: element,
  v_virtual_list: element,
  Input: { new: element },
  Scrollbar: { vertical: element },
  Popover: { new: element },
  HoverCard: { new: element },
  InputState: { new: () => ({ on() {}, value: () => "", set_value() {}, focus() {} }) },
  VirtualListScrollHandle: { new: () => ({ scroll_to_item() {} }) },
}));
mock.module("herdr", () => ({
  spaces: () => [],
  panes: () => [],
  focused: () => null,
  agents: () => [],
  exec: async () => ({ code: 1, stdout: "", stderr: "" }),
  hc: async () => ({ code: 1, stdout: "", stderr: "" }),
  appHome: () => "/tmp",
  readTextFile: async () => "",
  watchFolder: () => new Promise(() => {}),
  theme: () => kavexTheme,
  run: (name: string, args: any) => {
    commands.push([name, args]);
    if (name === "layout.resize" && args?.id && typeof args.px === "number") {
      const node = findNode(currentLayout, args.id);
      if (node) {
        node.size = { px: args.px };
        widths.push(args.px);
      }
    }
  },
  openOverlay: () => {},
  notify: () => {},
  nextCommand: () => new Promise(() => {}),
  layout: () => currentLayout,
  window: () => ({ platform: "windows" }),
  props: () => ({}),
}));

const cx: any = {
  focus_handle: () => ({ focus() {} }),
  notify() {},
  spawn() {},
  timer: { every() {}, after() {} },
};

beforeEach(() => {
  currentLayout = structuredClone(mainLayout);
  const panel = findNode(currentLayout, "panel");
  const body = findNode(currentLayout, "panel-body");
  panel.hidden = false;
  body.active = "changes";
  commands = [];
  widths = [];
  const store = new Map<string, string>();
  (globalThis as any).localStorage = {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => store.set(k, v),
  };
});

const { default: Changes } = await import("../defaults/mods/changes/main.js");

test("narrowing the Changes panel keeps the dragged width instead of fighting back to 680", () => {
  const panel = findNode(currentLayout, "panel");
  const view: any = new Changes();
  view.init({}, cx);
  view.render(cx);
  expect(panel.size.px).toBe(680);

  for (const width of [580, 500, 420, 330]) {
    panel.size = { px: width };
    widths.push(width);
    view.resized({ width, height: 800 }, cx);
    view.render(cx);
  }

  expect(widths).toEqual([580, 500, 420, 330]);
  expect(panel.size.px).toBe(330);
  expect(commands.filter(([name]) => name === "layout.resize")).toEqual([]);
  expect(view.width).toBe(330);
  expect(view.treeWidth()).toBe(140);
  expect(view.diffWidth()).toBeGreaterThanOrEqual(120);
});

test("reopening Changes after narrowing keeps the user's chosen panel width", () => {
  const panel = findNode(currentLayout, "panel");
  panel.size = { px: 460 };

  const view: any = new Changes();
  view.init({}, cx);
  view.resized({ width: 460, height: 800 }, cx);
  view.render(cx);

  expect(panel.size.px).toBe(460);
  expect(commands.filter(([name]) => name === "layout.resize")).toEqual([]);
});

test("narrowing the Changes diff header prevents the filename from overlapping diff stats", () => {
  const view: any = new Changes();
  view.init({}, cx);
  const file = { path: "ui/src/components/GitHubAccountCard.tsx", add: 1, del: 1, hunks: [], head: [], isDeleted: false };
  view.files = Array.from({ length: 594 }, (_, i) => i === 232 ? file : { path: `f${i}.ts`, add: 0, del: 0, hunks: [], head: [] });
  view.fileIndex = new Map(view.files.map((f: any, i: number) => [f.path, i]));
  view.open = file.path;
  view.large = true;
  view.showTree = true;
  view.render(cx);
  const t = view.cachedLook;

  // Wide diff column: full Previous/Next labels and folder prefix fit alongside the filename.
  view.width = 1000;
  const wide = view.fileHeader(file, t).el as El;
  expect(words(wide)).toContain("Previous file");
  expect(words(wide)).toContain("Next file");
  expect(words(wide)).toContain("GitHubAccountCard.tsx");
  expect(words(wide)).toContain("233 / 594");
  const wideLabel = byId(wide, "changes-file-label")!;
  expect(wideLabel).toBeDefined();
  expect(has(wideLabel, "overflow_hidden")).toBe(true);
  expect(arg(wideLabel, "min_w")).toBe(0);
  const wideName = all(wideLabel).find((el) => el.kids.includes("GitHubAccountCard.tsx"))!;
  expect(has(wideName, "flex_none")).toBe(false);
  expect(has(wideName, "max_w_full")).toBe(false);
  expect(arg(wideName, "min_w")).toBe(0);
  expect(has(wideName, "truncate")).toBe(true);

  // Compact diff column (~480 px): switch Previous/Next to compact icon buttons and drop folder prefix first.
  view.width = 720; // treeWidth=230, diffWidth=474
  const compact = view.fileHeader(file, t).el as El;
  const compactLead = byId(compact, "changes-file-lead")!;
  expect(has(compactLead, "flex_1")).toBe(true);
  expect(arg(compactLead, "min_w")).toBe(0);
  expect(has(compactLead, "overflow_hidden")).toBe(true);
  expect(words(compact)).not.toContain("Previous file");
  expect(words(compact)).not.toContain("Next file");
  expect(words(compact)).toContain("GitHubAccountCard.tsx");
  expect(words(compact)).toContain("233 / 594");
  expect(arg(byId(compact, "changes-prev")!, "accessibility_label")).toBe("Previous file");
  expect(arg(byId(compact, "changes-next")!, "accessibility_label")).toBe("Next file");
  const compactLabel = byId(compact, "changes-file-label")!;
  expect(words(compactLabel)).toEqual(["GitHubAccountCard.tsx"]);

  // Tight diff column (~300 px): hide the file counter too so filename and +1/-1 keep breathing room.
  view.width = 480; // treeWidth=173, diffWidth=291
  const tight = view.fileHeader(file, t).el as El;
  expect(words(tight)).not.toContain("233 / 594");
  expect(words(tight)).toContain("GitHubAccountCard.tsx");
  expect(words(tight)).toContain("+1");

  // Multi-file stacked fileRow uses the same clipped, shrinkable label and hides its counter when tight.
  const stackedRow = view.fileRow({ first: true, file }, t).el as El;
  const rowLabel = byId(stackedRow, "changes-file-label")!;
  expect(has(rowLabel, "overflow_hidden")).toBe(true);
  expect(words(stackedRow)).not.toContain("233 / 594");
  expect(words(stackedRow)).toContain("GitHubAccountCard.tsx");
  expect(words(stackedRow)).toContain("+1");
});
