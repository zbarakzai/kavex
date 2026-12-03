import { beforeEach, expect, mock, test } from "bun:test";

type Click = (event: unknown, context: typeof cx) => void;
type Page = { url: string; title: string; canBack?: boolean; canForward?: boolean };
type Event = { event: string; data: Page | { token: string; activate: boolean } };
type Call = { id: string; method: string; params?: { url?: string; token?: string } };

let clicks: Map<string, Click>, texts: string[], surfaces: string[];
let active: string, released: string[], focused: string[], addressFocus: number;
let calls: Call[], tasks: Promise<unknown>[], timers: (() => void)[];
let waiting: Map<string, (event: Event) => void>;
let request: (call: Call) => Page | Promise<Page>;

function element() {
  let id: string;
  const node: any = new Proxy({}, {
    get(_, key) {
      if (key === "when") return (show: boolean, build: (el: any) => any) => show ? build(node) : node;
      if (key === "id") return (value: string) => { id = value; return node; };
      if (key === "on_click") return (handler: Click) => { clicks.set(id, handler); return node; };
      if (key === "child") return (child: unknown) => { if (typeof child === "string") texts.push(child); return node; };
      return () => node;
    },
  });
  return node;
}

class Field {
  v: string;
  handlers = new Map<string, Function>();
  constructor({ value = "" }: { value?: string }) { this.v = value; }
  static new(options: { value?: string }) { return new Field(options); }
  on(event: string, listener: Function) { this.handlers.set(event, listener); }
  value() { return this.v; }
  set_value(value: string) { this.v = value; this.handlers.get("change")?.({}, cx); }
  focus() { addressFocus++; this.handlers.get("focus")?.({}, cx); }
  set_selected_range() {}
}

// The Browser draws from the window's tokens: give it the Kavex dark theme, flattened as the app does.
const kavex = await Bun.file(new URL("../defaults/themes/kavex.json", import.meta.url)).json();
const colors: Record<string, string> = { background: kavex.background, foreground: kavex.foreground, ...kavex.colors,
  ...Object.fromEntries(kavex.ansi.map((color: string, i: number) => [`ansi${i}`, color])) };
mock.module("gpui-kit", () => ({ View: class {}, div: element, image: element, svg: element }));
mock.module("gpui-base", () => ({ h_flex: element, v_flex: element, InputState: Field, TextareaState: Field, Input: { new: element }, Textarea: { new: element } }));
mock.module("herdr", () => ({
  theme: () => colors, BrowserSurface: { new: (id: string) => { surfaces.push(id); return element(); } },
  browserActivate: (id: string) => { active = id; },
  browserRelease: (id: string) => { released.push(id); waiting.delete(id); },
  browserFocus: (id: string) => { focused.push(id); },
  browserRegion: () => {},
  browserRequest: async (id: string, method: string, params?: Call["params"]) => {
    const call = { id, method, params }; calls.push(call); return request(call);
  },
  browserNextEvent: (id: string) => new Promise<Event>(resolve => waiting.set(id, resolve)),
  agents: () => [], focused: () => ({}), spaces: () => [{ active: true, id: "project" }],
  window: () => ({ platform: "windows" }), layout: () => null, props: () => ({}), shared: () => null,
  run: () => {}, hc: () => { throw new Error("unexpected send"); }, notify: () => {},
}));
const { default: Browser } = await import("../defaults/mods/browser/main.js");
const cx = {
  focus_handle: () => ({ focus() {} }), notify() {},
  spawn: (run: Function) => { tasks.push(run(cx)); },
  timer: { after: (_ms: number, f: Function) => { timers.push(() => f(cx)); } },
};

const url = (name: string) => `http://localhost:5173/${name}`;

beforeEach(() => {
  clicks = new Map(); texts = []; surfaces = [];
  active = ""; released = []; focused = []; addressFocus = 0;
  calls = []; tasks = []; timers = []; waiting = new Map();
  request = ({ params }) => ({ title: "", url: params?.url ?? "about:blank" });
  for (const name of ["localStorage", "sessionStorage"]) {
    const data = new Map<string, string>();
    Object.defineProperty(globalThis, name, { configurable: true, value: {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => data.set(key, value),
    } });
  }
});

function runTimers() { while (timers.length) timers.shift()!(); }
function open() { const view = new Browser(); view.init({}, cx); runTimers(); return view; }
function render(view: any) { clicks.clear(); texts = []; surfaces = []; view.render(); }
function click(view: any, id: string) {
  render(view);
  expect(clicks.has(id)).toBe(true);
  clicks.get(id)!({}, cx);
  runTimers();
}
function tabButton(id: string) { return "browser-tab-" + id; }
function closeButton(id: string) { return "browser-tab-close-" + id; }
function go(view: any, target: string) {
  view.addressInput.set_value(target);
  view.addressInput.handlers.get("submit")!({}, cx);
  runTimers();
  return tasks.at(-1);
}

test("the blank tab and persistent New tab control work before Chromium starts", () => {
  const view = open();
  const opening = active;
  expect(opening).toBe("preview");
  expect(addressFocus).toBe(1);
  view.addressInput.handlers.get("submit")!({}, cx);
  expect(view.page.error).toBeNull();
  click(view, "browser-new-tab");
  expect(active).not.toBe(opening);
  expect(view.addressInput.value()).toBe("");
  expect(addressFocus).toBe(2);
  expect(calls).toEqual([]);
  render(view);
  expect(clicks.has(tabButton(opening))).toBe(true);
  expect(clicks.has(tabButton(active))).toBe(true);
  expect(surfaces).toEqual([]);
});

test("switching preserves each page, title, history and unfinished address", async () => {
  const view = open(), first = active;
  request = ({ method, params }) => method === "back"
    ? { title: "Earlier", url: url("earlier"), canForward: true }
    : { title: params?.url === url("one") ? "One" : "Two", url: params!.url!, canBack: params?.url === url("one") };
  await go(view, url("one"));
  view.addressInput.set_value("unfinished address");
  click(view, "browser-new-tab");
  const second = active;
  await go(view, url("two"));
  render(view);
  expect(texts).toContain("One");
  expect(texts).toContain("Two");
  expect(surfaces).toEqual([second]);
  expect(clicks.has("browser-back")).toBe(false);
  click(view, tabButton(first));
  expect(view.addressInput.value()).toBe("unfinished address");
  expect(view.page.title).toBe("One");
  click(view, "browser-back");
  await tasks.at(-1);
  expect(calls.at(-1)).toMatchObject({ id: first, method: "back" });
  expect(view.page).toMatchObject({ title: "Earlier", canForward: true });
  click(view, tabButton(second));
  expect(view.page).toMatchObject({ title: "Two", canForward: false });
  expect(view.addressInput.value()).toBe(url("two"));
});

test("background results update only their original tab", async () => {
  const view = open(), first = active;
  let finish!: (value: Page) => void;
  request = () => new Promise<Page>(resolve => { finish = resolve; });
  const pending = go(view, url("slow"));
  click(view, "browser-new-tab");
  const second = active;
  finish({ url: url("slow"), title: "Slow" });
  await pending;
  waiting.get(first)?.({ event: "state", data: { url: url("moved"), title: "Moved" } });
  await Promise.resolve();
  expect(active).toBe(second);
  expect(view.addressInput.value()).toBe("");
  expect(view.page.title).toBe("");
  click(view, tabButton(first));
  expect(view.addressInput.value()).toBe(url("moved"));
  expect(view.page.title).toBe("Moved");
});

test("close retires inactive or selected sessions, with a fresh blank after the last", async () => {
  const view = open(), first = active;
  await go(view, url("one"));
  click(view, "browser-new-tab");
  const second = active;
  click(view, "browser-new-tab");
  const third = active;
  click(view, tabButton(second));
  click(view, closeButton(first));
  expect(active).toBe(second);
  click(view, closeButton(second));
  expect(active).toBe(third);
  click(view, closeButton(third));
  expect([first, second, third]).not.toContain(active);
  expect(released).toEqual([first, second, third]);
  expect(view.addressInput.value()).toBe("");
  expect(view.page.url).toBe("");
  expect(calls.map(({ method }) => method)).toEqual(["navigate"]);
});

test("closing during navigation cannot repaint or focus the replacement tab", async () => {
  const view = open(), first = active;
  let finish!: (value: Page) => void;
  request = () => new Promise<Page>(resolve => { finish = resolve; });
  const pending = go(view, url("slow"));
  click(view, closeButton(first));
  focused.length = 0;
  const replacement = active;
  finish({ url: url("slow"), title: "Finished after close" });
  await pending;
  runTimers();
  expect(released).toEqual([first]);
  expect(active).toBe(replacement);
  expect(view.addressInput.value()).toBe("");
  expect(view.page.title).toBe("");
  expect(focused).toEqual([]);
});

test("restarting the app starts one tab at the last selected address", async () => {
  const view = open();
  await go(view, url("first"));
  click(view, "browser-new-tab");
  await go(view, url("second"));
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });
  calls = [];
  request = ({ method, params }) => method === "state"
    ? { url: url("first"), title: "Old preview session" }
    : { url: params!.url!, title: "Last selected" };
  const reopened = open();
  await tasks.at(-1);
  expect(reopened.addressInput.value()).toBe(url("second"));
  expect(calls).toEqual([{ id: "preview", method: "navigate", params: { url: url("second") } }]);
});

test("a page opening a new window adopts its live page into a Browser tab", async () => {
  const view = open(), opener = active;
  request = ({ params, method }) => method === "adopt"
    ? { url: url("child"), title: "Child" }
    : { url: params!.url!, title: "Opener" };
  await go(view, url("opener"));
  const token = "be4dc9ab-26ec-44f1-a9da-d4faf09fc115";
  waiting.get(opener)!({ event: "popup", data: { token, activate: true } });
  await Promise.resolve();
  const child = active;
  await tasks.at(-1);
  expect(child).not.toBe(opener);
  expect(calls.at(-1)).toEqual({ id: child, method: "adopt", params: { token } });
  expect(view.page.title).toBe("Child");
  click(view, tabButton(opener));
  expect(view.page.title).toBe("Opener");
  waiting.get(opener)!({ event: "popup", data: { token, activate: false } });
  await Promise.resolve();
  await tasks.at(-1);
  expect(active).toBe(opener);
  expect(calls.at(-1)?.id).not.toBe(opener);
  expect(view.page.title).toBe("Opener");
});
