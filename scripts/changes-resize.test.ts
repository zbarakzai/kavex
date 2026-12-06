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

const element = (): any => {
  const self: any = new Proxy({}, {
    get: (_t, k: string) => {
      if (k === "when") return (on: unknown, f: (s: any) => any) => (on ? f(self) : self);
      return () => self;
    },
  });
  return self;
};

let currentLayout: any = null;
let commands: [string, any][] = [];
let widths: number[] = [];

mock.module("gpui-kit", () => ({ View: class {}, div: element, image: element, svg: element }));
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
