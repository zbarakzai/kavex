import { beforeEach, expect, mock, test } from "bun:test";

type Call = { method: string; params?: unknown };
let calls: Call[], commands: unknown[], sends: string[][], tasks: Promise<unknown>[];
let entries: {address: string; space: string; tab_name: string; program: {name: string}}[];
let state: Record<string, unknown>, storage: Map<string, string>, bridgeError: Error | null, sendCode: number, stopped: boolean;
let opening: {url: string; serial: number; localStartup?: boolean} | undefined, activeSpace: string, panelProps: Record<string, unknown>;
let focusCount: number, timers: (() => void)[];
let regionMode: boolean[], copies: string[];
function element() {
  const node: any = new Proxy({}, {
    get(_, key) {
      if (key === "when") return (s: boolean, f: (el: any) => any) => s ? f(node) : node;
      return () => node;
    },
  });
  return node;
}
class Field {
  v: string;
  constructor(options: {value?: string}) { this.v = options.value ?? ""; }
  static new(options: {value?: string}) { return new Field(options); }
  on() {}
  value() { return this.v; }
  set_value(v: string) { this.v = v; }
  focus() {}
  set_selected_range() {}
}
mock.module("gpui-kit", () => ({ View: class {}, div: element, svg: element }));
mock.module("gpui-base", () => ({ h_flex: element, v_flex: element, InputState: Field, TextareaState: Field, Input: { new: element }, Textarea: { new: element } }));
mock.module("herdr", () => ({
  theme: () => ({}), BrowserSurface: { new: element },
  browserFocus: () => { focusCount++; },
  browserRegion: (_id: string, active: boolean) => { regionMode.push(active); },
  browserRequest: async (_id: string, method: string, params: unknown) => {
    calls.push({ method, params });
    if (bridgeError) throw bridgeError;
    if (method === "screenshot") return {path: "C:/scratch/region.png"};
    return method === "console" || method === "network" ? [] : state;
  },
  browserNextEvent: async () => new Promise(() => {}),
  spaces: () => [{ active: true, id: activeSpace }],
  focused: () => ({ terminal: "t2" }),
  agents: () => entries,
  window: () => ({ platform: "windows" }),
  props: () => panelProps,
  shared: () => opening,
  run: (name: string, args: unknown) => { commands.push({ name, args }); },
  hc: async (args: string[]) => { sends.push(args); return { code: sendCode, stderr: sendCode ? "agent is gone" : "" }; },
  notify: () => {},
}));
const { default: Browser } = await import("../defaults/mods/browser/main.js");
const cx = {
  focus_handle: () => ({ focus() {} }), spawn: (run: Function) => { tasks.push(run(cx)); },
  timer: { after: (_ms: number, f: Function) => { timers.push(() => f(cx)); } }, notify() {}, stop_propagation: () => { stopped = true; },
  write_to_clipboard: (value: string) => { copies.push(value); },
};
function open() { const view = new Browser(); view.init({}, cx); return view; }
function pick(view: any) {
  view.page.inspecting = true;
  view.receive({ event: "selection", data: { kind: "pick", element: { selector: "#action", tag: "button", text: "Primary action" }, screenshot: { path: "C:/scratch/action.png" } } }, cx);
  view.noteInput.set_value("Use less padding.");
  view.savePin(cx);
}
beforeEach(() => {
  calls = []; commands = []; sends = []; tasks = []; bridgeError = null; sendCode = 0; stopped = false;
  opening = undefined; activeSpace = "project"; panelProps = {};
  focusCount = 0; timers = [];
  regionMode = []; copies = [];
  state = { url: "http://localhost:5173/", title: "Fixture", loading: false, canBack: true, canForward: false, error: null, inspecting: false };
  entries = ["t1", "t2"].map((address) => ({ address, space: "project", tab_name: address, program: {name: address} }));
  storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
});

test("a blank panel does not start Chromium; Go, Back and Reload use the retained session", async () => {
  const view = open();
  timers.shift()!(); // mount the otherwise idle event listener
  tasks.shift(); // the event listener is intentionally still waiting
  expect(calls).toEqual([]);
  view.addressInput.set_value("localhost:5173");
  view.go(cx);
  await tasks.at(-1);
  while (timers.length) timers.shift()!();
  expect(focusCount).toBe(1);
  expect(calls).toEqual([{ method: "navigate", params: { url: "http://localhost:5173/" } }]);
  expect(view.page).toMatchObject({ title: "Fixture", canBack: true });
  view.command("back", cx);
  view.command("reload", cx);
  await Promise.all(tasks);
  expect(calls.map((call) => call.method)).toEqual(["navigate", "back", "reload"]);
  expect(sends).toEqual([]);
});

test("a browser helper failure keeps the requested address usable for a retry", async () => {
  const view = open();
  bridgeError = new Error("Chromium not installed");
  view.addressInput.set_value("localhost:5173");
  view.go(cx);
  await tasks.at(-1);
  expect(view.page.error).toBe("Chromium not installed");
  expect(view.addressInput.value()).toBe("http://localhost:5173/");
  bridgeError = null;
  view.retry(cx);
  await tasks.at(-1);
  expect(view.page).toMatchObject({ error: null, title: "Fixture" });
});

test("the choice to send targets the current local agent and a failed send keeps notes queued", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  expect(view.pins()).toHaveLength(1);
  expect(sends).toEqual([]);
  expect(view.recipient().address).toBe("t2");
  sendCode = 1;
  view.send(cx);
  await tasks.at(-1);
  expect(view.pins()).toHaveLength(1);
  expect(sends[0][0]).toBe("send");
  expect(sends[0][1]).toBe("t2");
  expect(sends[0][2]).toContain("#action");
  expect(sends[0][2]).toContain("C:/scratch/action.png");
  sendCode = 0;
  view.send(cx);
  await tasks.at(-1);
  expect(view.pins()).toEqual([]);
});

test("Escape dismisses the element draft, then design mode, then returns to the agent", async () => {
  const view = open();
  view.page.inspecting = true;
  view.receive({ event: "selection", data: { kind: "pick", element: { tag: "div" } } }, cx);
  view.key({ key: "escape", modifiers: {} }, cx);
  expect(view.draft).toBeNull();
  expect(view.page.inspecting).toBe(true);
  view.key({ key: "escape", modifiers: {} }, cx);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "inspect", params: { enabled: false } });
  view.key({ key: "escape", modifiers: {} }, cx);
  expect(stopped).toBe(true);
  expect(commands.at(-1)).toEqual({ name: "pane.focus", args: { terminal: "t2" } });
});

test("a command-open request is consumed once and the existing session is not navigated on remount", async () => {
  opening = { serial: 1, url: "http://localhost:5173/", localStartup: true };
  const view = open();
  view.start(cx);
  await tasks.at(-1);
  view.readOpen(cx);
  expect(calls).toEqual([{ method: "navigate", params: {url: "http://localhost:5173/", localStartup: true} }]);
  while (timers.length) timers.shift()!();
  expect(focusCount).toBe(0);
  opening = undefined;
  const reopened = open();
  reopened.start(cx);
  await tasks.at(-1);
  expect(calls.map((call) => call.method)).toEqual(["navigate", "state"]);
  expect(reopened.page.canBack).toBe(true);
});

test("closing hides the stock panel or closes just the Browser fallback tab", () => {
  const view = open();
  view.close(cx);
  expect(commands.at(-1)).toEqual({ name: "layout.hide", args: { id: "panel" } });
  panelProps = { browserTab: true };
  view.close(cx);
  expect(commands.at(-1)).toEqual({ name: "tab.close", args: undefined });
});

test("a chosen agent that disappears is not silently replaced, and notes stay in their space", () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  view.nextRecipient(cx);
  expect(view.recipient().address).toBe("t1");
  entries = entries.filter(({ address }) => address !== "t1");
  view.send(cx);
  expect(sends).toEqual([]);
  expect(view.pins()).toHaveLength(1);
  activeSpace = "another";
  entries.push({ address: "t3", space: "another", tab_name: "t3", program: { name: "t3" } });
  expect(view.pins()).toHaveLength(0);
  expect(view.recipient()?.address).toBe("t3");
  activeSpace = "project";
  expect(view.pins()).toHaveLength(1);
  expect(view.recipient()).toBeNull();
  view.nextRecipient(cx);
  expect(view.recipient()?.address).toBe("t2");
});

test("a native drag makes a queued region screenshot without sending", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.toggleRegion(cx);
  expect(regionMode).toEqual([true]);
  const rect = { x: 12, y: 21, width: 220, height: 94 };
  view.receive({ event: "region", data: { rect } }, cx);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "screenshot", params: { rect } });
  view.noteInput.set_value("Crop this region.");
  view.savePin(cx);
  expect(view.pins()[0]).toMatchObject({kind: "region", rect, screenshot: "C:/scratch/region.png", note: "Crop this region."});
  expect(sends).toEqual([]);
});

test("edit, copy an individual draft without submitting, then send just that note", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  pick(view);
  const id = view.pins()[0].id;
  view.editPin(id, cx);
  view.noteInput.set_value("Change only this one.");
  view.savePin(cx);
  view.selectPin(id, cx);
  view.copyDraft(cx);
  expect(copies[0]).toContain("Change only this one.");
  expect(copies[0]).not.toContain("Use less padding.");
  expect(sends).toEqual([]);
  view.send(cx);
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Change only this one.");
  expect(sends[0][2]).not.toContain("Use less padding.");
  expect(view.pins()).toHaveLength(1);
  expect(view.pins()[0].note).toEqual("Use less padding.");
  view.removePin(view.pins()[0].id, cx);
  expect(view.pins()).toEqual([]);
  expect(sends).toHaveLength(1);
});
