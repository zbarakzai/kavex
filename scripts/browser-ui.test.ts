import { beforeEach, expect, mock, test } from "bun:test";

type Call = { method: string; params?: unknown };
let calls: Call[], commands: unknown[], sends: string[][], tasks: Promise<unknown>[];
let entries: {address: string; space: string; tab_name: string; program: {name: string}}[];
let focusedAddress: string;
let state: Record<string, unknown>, storage: Map<string, string>, bridgeError: Error | null, sendCode: number, stopped: boolean;
let sendWait: Promise<void> | null;
let opening: {url: string; serial: number; localStartup?: boolean} | undefined, activeSpace: string, panelProps: Record<string, unknown>;
let focusCount: number, timers: (() => void)[];
let regionMode: boolean[], copies: string[];
type ClickHandler = (event: unknown, context: typeof cx) => void;
let clickHandlers: Map<string, ClickHandler>;
let renderedText: Set<string>;
let renderedIds: Set<string>;
let renderedSizing: Map<string, Record<string, unknown>>;
let keyBindings: {keystroke: string; action: string; context?: string}[];
let actionHandlers: Map<string, ClickHandler>;
let noteKeyContext: string | undefined;
function element() {
  let id: string;
  const node: any = new Proxy({}, {
    get(_, key) {
      if (key === "when") return (s: boolean, f: (el: any) => any) => s ? f(node) : node;
      if (key === "id") return (value: string) => { id = value; renderedIds.add(value); return node; };
      if (key === "on_click") return (handler: ClickHandler) => { clickHandlers.set(id, handler); return node; };
      if (key === "on_action") return (action: string, handler: ClickHandler) => { actionHandlers.set(action, handler); return node; };
      if (key === "key_context") return (context: string) => { noteKeyContext = context; return node; };
      if (key === "child") return (value: unknown) => { if (typeof value === "string") renderedText.add(value); return node; };
      if (typeof key === "string" && ["h", "size_full", "flex_none", "overflow_y_scrollbar"].includes(key)) {
        return (value: unknown = true) => {
          if (id) renderedSizing.set(id, { ...renderedSizing.get(id), [key]: value });
          return node;
        };
      }
      return () => node;
    },
  });
  return node;
}
class Field {
  v: string;
  listeners = new Map<string, Function>();
  constructor(options: {value?: string}) { this.v = options.value ?? ""; }
  static new(options: {value?: string}) { return new Field(options); }
  on(event: string, fn: Function) { this.listeners.set(event, fn); }
  value() { return this.v; }
  set_value(v: string) { this.v = v; }
  focus() {}
  set_selected_range() {}
}
mock.module("gpui-kit", () => ({ View: class {}, div: element, svg: element }));
mock.module("gpui-base", () => ({ h_flex: element, v_flex: element, InputState: Field, TextareaState: Field, Input: { new: element }, Textarea: { new: element } }));
mock.module("herdr", () => ({
  theme: () => ({}), BrowserSurface: { new: element },
  browserActivate: () => {}, browserRelease: () => {},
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
  focused: () => ({ terminal: focusedAddress }),
  agents: () => entries,
  window: () => ({ platform: "windows" }),
  props: () => panelProps,
  shared: () => opening,
  run: (name: string, args: unknown) => { commands.push({ name, args }); },
  hc: async (args: string[]) => {
    const code = sendCode;
    sends.push(args);
    if (sendWait) await sendWait;
    return { code, stderr: code ? "agent is gone" : "" };
  },
  notify: () => {},
}));
const { default: Browser } = await import("../defaults/mods/browser/main.js");
const cx = {
  focus_handle: () => ({ focus() {} }), spawn: (run: Function) => { tasks.push(run(cx)); },
  bind_keys: (bindings: typeof keyBindings) => keyBindings.push(...bindings),
  timer: { after: (_ms: number, f: Function) => { timers.push(() => f(cx)); } }, notify() {}, stop_propagation: () => { stopped = true; },
  write_to_clipboard: (value: string) => { copies.push(value); },
};
// GPUI gives each synchronous render and click its own context.
function withCallContext<T>(run: (context: typeof cx) => T, base = cx): T {
  let active = true;
  const context = new Proxy(base, {
    get(target, key, receiver) {
      if (!active) throw new Error("cx is no longer valid");
      return Reflect.get(target, key, receiver);
    },
  });
  try { return run(context); } finally { active = false; }
}
function render(view: any) {
  clickHandlers.clear();
  actionHandlers.clear();
  noteKeyContext = undefined;
  renderedText.clear();
  renderedIds.clear();
  renderedSizing.clear();
  withCallContext((cx) => view.render(cx));
  return renderedText;
}
function click(view: any, id: string) {
  render(view);
  const handler = clickHandlers.get(id);
  expect(handler).toBeDefined();
  let notifications = 0;
  withCallContext((cx) => handler!({}, cx), { ...cx, notify: () => { notifications++; } });
  return notifications;
}
function open() { const view = new Browser(); view.init({}, cx); return view; }
function noteKey(view: any, key: "enter" | "shift-enter") {
  render(view);
  const binding = keyBindings.find((row) => row.keystroke === key && row.context === noteKeyContext + " > Input");
  const handler = binding && actionHandlers.get(binding.action);
  if (handler) withCallContext((cx) => handler({}, cx));
  else {
    // The native Textarea's unbound Enter variants insert a line before emitting submit.
    view.noteInput.set_value(view.noteInput.value() + "\n");
    view.noteInput.listeners.get("submit")?.({ secondary: false, shift: key === "shift-enter" }, cx);
  }
}
function draftNote(view: any, note = "Use less padding.") {
  view.page.inspecting = true;
  view.receive({ event: "selection", data: { kind: "pick", element: { selector: "#action", tag: "button", text: "Primary action" }, screenshot: { path: "C:/scratch/action.png" } } }, cx);
  view.noteInput.set_value(note);
}
function pick(view: any) {
  draftNote(view);
  click(view, "browser-note-add");
}
beforeEach(() => {
  calls = []; commands = []; sends = []; tasks = []; bridgeError = null; sendCode = 0; stopped = false;
  sendWait = null;
  opening = undefined; activeSpace = "project"; panelProps = {};
  focusedAddress = "t2";
  focusCount = 0; timers = [];
  regionMode = []; copies = [];
  clickHandlers = new Map();
  actionHandlers = new Map(); keyBindings = [];
  renderedText = new Set();
  renderedIds = new Set();
  renderedSizing = new Map();
  state = { url: "http://localhost:5173/", title: "Fixture", loading: false, canBack: true, canForward: false, error: null, inspecting: false };
  entries = ["t1", "t2"].map((address) => ({ address, space: "project", tab_name: address, program: {name: address} }));
  storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  const session = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v) } });
});

test("clicking Queue note uses a live event context after render returns", () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.receive({ event: "selection", data: { kind: "pick", element: { selector: "#action", tag: "button" } } }, cx);
  view.noteInput.set_value("Use less padding.");
  expect(click(view, "browser-note-add")).toBeGreaterThan(0);
  expect(view.pins()).toEqual([expect.objectContaining({ selector: "#action", note: "Use less padding." })]);
  expect(view.draft).toBeNull();
  expect(sends).toEqual([]);
});

test("a blank panel does not start Chromium; navigation buttons use the retained session", async () => {
  const view = open();
  timers.shift()!(); // mount the otherwise idle event listener
  tasks.shift(); // the event listener is intentionally still waiting
  expect(calls).toEqual([]);
  view.addressInput.set_value("localhost:5173");
  click(view, "browser-go");
  await tasks.at(-1);
  while (timers.length) timers.shift()!();
  expect(focusCount).toBe(1);
  expect(calls).toEqual([{ method: "navigate", params: { url: "http://localhost:5173/" } }]);
  expect(view.page).toMatchObject({ title: "Fixture", canBack: true });
  state.canForward = true;
  click(view, "browser-back");
  await tasks.at(-1);
  click(view, "browser-forward");
  await tasks.at(-1);
  click(view, "browser-reload");
  click(view, "browser-stop");
  await Promise.all(tasks);
  expect(calls.map((call) => call.method)).toEqual(["navigate", "back", "forward", "reload", "stop"]);
  expect(view.page.loading).toBe(false);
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
  click(view, "browser-retry");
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
  click(view, "browser-send");
  await tasks.at(-1);
  expect(view.pins()).toHaveLength(1);
  expect(sends[0][0]).toBe("send");
  expect(sends[0][1]).toBe("t2");
  expect(sends[0][2]).toContain("#action");
  expect(sends[0][2]).toContain("C:/scratch/action.png");
  sendCode = 0;
  click(view, "browser-send");
  await tasks.at(-1);
  expect(view.pins()).toEqual([]);
});

test("Design Mode names the recipient before selecting and sends only the current note on request", async () => {
  entries[0].program.name = "Claude";
  entries[1].program.name = "Codex";
  entries.push({ address: "remote/t3", space: "project", tab_name: "Remote", program: { name: "Remote" } });
  entries.push({ address: "t4", space: "other", tab_name: "Other", program: { name: "Other" } });
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  state.inspecting = true;
  click(view, "browser-inspect");
  await tasks.at(-1);
  expect([...render(view)].some((text) => text.includes("Codex"))).toBe(true);
  expect([...renderedText].some((text) => text.includes("click to add a note"))).toBe(true);
  expect(clickHandlers.has("browser-send-note")).toBe(false);
  click(view, "browser-recipient");
  render(view);
  expect([...renderedText].join(" ")).toContain("Claude");
  expect(clickHandlers.has("browser-recipient-remote/t3")).toBe(false);
  expect(clickHandlers.has("browser-recipient-t4")).toBe(false);
  click(view, "browser-recipient-t1");
  pick(view);
  draftNote(view, "Use a stronger border.");
  expect(render(view).has("Send note to Claude")).toBe(true);
  click(view, "browser-recipient");
  click(view, "browser-recipient-t2");
  expect(render(view).has("Send note to Codex")).toBe(true);
  expect(view.noteInput.value()).toBe("Use a stronger border.");
  view.noteInput.listeners.get("submit")!({ secondary: false }, cx);
  expect(sends).toEqual([]);
  click(view, "browser-send-note");
  expect(render(view).has("Sending…")).toBe(true);
  expect(clickHandlers.has("browser-send-note")).toBe(false);
  await tasks.at(-1);
  expect(sends).toHaveLength(1);
  expect(sends[0].slice(0, 2)).toEqual(["send", "t2"]);
  expect(sends[0][2]).toContain("Use a stronger border.");
  expect(sends[0][2]).toContain("#action");
  expect(sends[0][2]).toContain("C:/scratch/action.png");
  expect(sends[0][2]).not.toContain("Use less padding.");
  expect(view.pins()).toHaveLength(1);
  expect(view.draft).toBeNull();
  expect(render(view).has("Note sent to Codex.")).toBe(true);
});

test("direct send failure keeps the draft and permits an explicit retry", async () => {
  const view = open();
  draftNote(view);
  sendCode = 1;
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect([...render(view)].join(" ")).toContain("agent is gone");
  expect(view.noteInput.value()).toBe("Use less padding.");
  expect(view.pins()).toEqual([]);
  expect(view.draft.pin.selector).toBe("#action");
  sendCode = 0;
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends).toHaveLength(2);
  expect(sends[1]).toEqual(sends[0]);
  expect(view.draft).toBeNull();
});

test("two tabs retain recipients, drafts and queues without cross-tab delivery", async () => {
  const view = open();
  const a = view.tab;
  pick(view);
  click(view, "browser-recipient");
  click(view, "browser-recipient-t1");
  expect(render(view).has("Send queued note to t1")).toBe(false);
  expect(renderedText.has("Assign 1 queued note to t1")).toBe(true);
  click(view, "browser-assign-notes");
  render(view);
  const sendFromA = clickHandlers.get("browser-send")!;
  focusedAddress = "t2";
  const b = view.addTab(cx);
  expect(view.recipient().address).toBe("t2");
  expect(view.pins()).toHaveLength(0);
  withCallContext((cx) => sendFromA({}, cx));
  expect(sends).toEqual([]);
  draftNote(view, "Only tab B.");
  view.selectTab(a, cx);
  expect(view.recipient().address).toBe("t1");
  expect(view.draft).toBeNull();
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends[0].slice(0, 2)).toEqual(["send", "t1"]);
  expect(sends[0][2]).not.toContain("Only tab B.");
  focusedAddress = "t1";
  view.selectTab(b, cx);
  expect(view.noteInput.value()).toBe("Only tab B.");
  expect(render(view).has("Send note to t2")).toBe(true);
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[1].slice(0, 2)).toEqual(["send", "t2"]);
  expect(sends[1][2]).toContain("Only tab B.");
});

test("a page-opened tab inherits its opener's recipient but not its queued notes", async () => {
  const view = open(), opener = view.tab;
  pick(view);
  focusedAddress = "t1";
  view.receive({ event: "popup", data: { token: "example", activate: false } }, cx, opener);
  await tasks.at(-1);
  view.selectTab(view.tabs.at(-1), cx);
  expect(view.recipient().address).toBe("t2");
  expect(view.pins()).toEqual([]);
  expect(sends).toEqual([]);
});

test("Enter sends an eligible draft, Shift+Enter writes a line, and failure is retryable", async () => {
  const view = open();
  draftNote(view, "");
  noteKey(view, "enter");
  expect(sends).toEqual([]);
  expect(view.noteInput.value()).toBe("");
  view.noteInput.set_value("First line.");
  noteKey(view, "shift-enter");
  expect(sends).toEqual([]);
  expect(view.noteInput.value()).toBe("First line.\n");
  view.noteInput.set_value(view.noteInput.value() + "Second line.");
  click(view, "browser-recipient");
  noteKey(view, "enter");
  expect(sends).toEqual([]);
  view.key({ key: "escape", modifiers: {} }, cx);
  expect(view.draft).not.toBeNull();
  sendCode = 1;
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(sends[0][1]).toBe("t2");
  expect(sends[0][2]).toContain("First line.\nSecond line.");
  expect(view.noteInput.value()).toBe("First line.\nSecond line.");
  sendCode = 0;
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(sends[1]).toEqual(sends[0]);
  expect(view.draft).toBeNull();
});

test("saved legacy notes keep evidence and require explicit assignment before sending", async () => {
  storage.set("browser.notes", JSON.stringify({ project: [{ id: "old", kind: "region", url: "http://localhost:5173/",
    note: "Saved before tabs.", screenshot: "C:/scratch/old.png", rect: { x: 1, y: 2, width: 60, height: 30 },
  }] }));
  const view = open();
  expect(view.pins()).toHaveLength(1);
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(false);
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies[0]).toContain("C:/scratch/old.png");
  click(view, "browser-assign-notes");
  expect(sends).toEqual([]);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Saved before tabs.");
  expect(view.pins()).toEqual([]);
});

test("a closed tab's failed in-flight queue cannot be assigned until its send settles", async () => {
  const view = open(), a = view.tab;
  pick(view);
  let finish!: () => void;
  sendWait = new Promise((resolve) => { finish = resolve; });
  sendCode = 1;
  click(view, "browser-send");
  const delivery = tasks.at(-1);
  focusedAddress = "t1";
  view.addTab(cx);
  view.closeTab(a, cx);
  expect(view.pins()).toHaveLength(0);
  finish();
  await delivery;
  expect(view.pins()).toHaveLength(1);
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(false);
  click(view, "browser-assign-notes");
  expect(sends).toHaveLength(1);
  expect(sends[0][1]).toBe("t2");
  sendWait = null;
  sendCode = 0;
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends[1][1]).toBe("t1");
  expect(view.pins()).toEqual([]);
});

test("a restarted preview can recover saved evidence without claiming its old tab's delivery", () => {
  const first = open();
  pick(first);
  sessionStorage.setItem("browser.tabs", "null");
  focusedAddress = "t1";
  const view = open();
  expect(view.tab.id).toBe(first.tab.id);
  expect(view.recipient().address).toBe("t1");
  expect(view.pins()).toHaveLength(1);
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(false);
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies[0]).toContain("C:/scratch/action.png");
  expect(sends).toEqual([]);
});

test("recipient and queue rows have non-shrinking height inside a bounded viewport", () => {
  const view = open();
  view.page.inspecting = true;
  click(view, "browser-recipient");
  render(view);
  expect(renderedSizing.get("browser-recipient-list")).toMatchObject({ h: 58, flex_none: true, overflow_y_scrollbar: true });
  expect(renderedSizing.get("browser-recipient-t1")).toMatchObject({ h: 24, flex_none: true });
  for (let i = 0; i < 6; ++i) entries.push({ address: `other${i}`, space: activeSpace, tab_name: `Other ${i}`, program: { name: "Other" } });
  render(view);
  expect(renderedSizing.get("browser-recipient-list")?.h).toBe(110);
  click(view, "browser-recipient-t1");
  draftNote(view);
  click(view, "browser-note-add");
  render(view);
  expect(renderedSizing.get("browser-pin-list")).toMatchObject({ h: 28, flex_none: true });
  expect(renderedSizing.get(view.pins()[0].id)).toMatchObject({ h: 27, flex_none: true });
  view.tab.diagnostic = "console";
  view.tab.logs = [{ text: "A fixture log", level: "info" }];
  render(view);
  expect(renderedSizing.get("browser-diagnostics-list")).toMatchObject({ h: 18, flex_none: true });
  expect(renderedSizing.get("browser-log-0")).toMatchObject({ h: 18, flex_none: true });
});

test("the editor beside an element keeps the recipient and direct send together", async () => {
  const view = open();
  view.page.inspecting = true;
  view.previewSize = { width: 720, height: 450 };
  view.receive({ event: "selection", data: { kind: "pick", viewport: view.previewSize,
    element: { selector: "#action", tag: "button", rect: { x: 70, y: 110, width: 120, height: 32 } },
  } }, cx);
  view.noteInput.set_value("Make the label bolder.");
  expect(render(view).has("Send note to t2")).toBe(true);
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
  expect(parseFloat(String(renderedSizing.get("browser-anchored-editor")?.h)) / 100 * view.previewSize.height).toBeGreaterThan(145);
  expect(renderedSizing.get("browser-anchor-scroll")).toMatchObject({ size_full: true, flex_none: true, overflow_y_scrollbar: true });
  expect(clickHandlers.has("browser-recipient")).toBe(true);
  expect(clickHandlers.has("browser-note-add")).toBe(true);
  expect(sends).toEqual([]);
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Make the label bolder.");
  expect(render(view).has("Note sent to t2.")).toBe(true);
  expect(renderedIds.has("browser-anchored-editor")).toBe(false);
});

test("the same editor follows anchor geometry and clears on Escape without exiting Design Mode", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.previewSize = { width: 640, height: 520 };
  const element = { selector: "#action", tag: "button", rect: { x: 40, y: 70, width: 120, height: 42 } };
  const update = (kind: string, at = element) => view.receive({ event: "selection", data: {
    kind, element: at, viewport: { width: 640, height: 520 },
  } }, cx);
  update("hover");
  render(view);
  expect(renderedIds.has("browser-anchored-editor")).toBe(false);
  update("pick");
  const draft = view.draft;
  view.noteInput.set_value("Keep the note while moving.");
  update("leave");
  render(view);
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
  update("anchor", { ...element, rect: { ...element.rect, y: -80 } });
  render(view);
  expect(renderedIds.has("browser-anchored-editor")).toBe(false);
  expect(renderedIds.has("browser-send-note")).toBe(true);
  update("anchor");
  render(view);
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
  expect(view.draft).toBe(draft);
  expect(view.noteInput.value()).toBe("Keep the note while moving.");
  view.key({ key: "escape", modifiers: {} }, cx);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "pointer", params: { kind: "clear", x: 0, y: 0 } });
  expect(view.draft).toBeNull();
  expect(view.page.inspecting).toBe(true);
  expect(sends).toEqual([]);
});

test("a primary drag can capture a region without arming the Region button", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  const rect = { x: 20, y: 30, width: 120, height: 100 };
  expect(view.region).toBe(false);
  view.receive({ event: "region", data: { implicit: true, rect } }, cx);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "screenshot", params: { rect } });
  expect(view.draft.pin).toMatchObject({ kind: "region", rect });
  expect(sends).toEqual([]);
});

test("text entered while the previous version is sending stays in a draft", async () => {
  const view = open();
  draftNote(view);
  click(view, "browser-send-note");
  view.noteInput.set_value("This edit has not been sent.");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Use less padding.");
  expect(sends[0][2]).not.toContain("This edit has not been sent.");
  expect(view.draft).not.toBeNull();
  expect(view.noteInput.value()).toBe("This edit has not been sent.");
  expect([...render(view)].join(" ")).toContain("Your newer edit is still a draft.");
});

test("an unavailable recipient leaves copy and queue usable without submitting", () => {
  const view = open();
  entries = [{ address: "remote/t1", space: "project", program: { name: "Remote" }, tab_name: "Remote" }];
  draftNote(view);
  expect([...render(view)].join(" ")).toContain("Start a local agent in this space");
  expect(clickHandlers.has("browser-send-note")).toBe(false);
  click(view, "browser-copy-note");
  expect(copies[0]).toContain("Use less padding.");
  expect(copies[0]).toContain("C:/scratch/action.png");
  click(view, "browser-note-add");
  expect(view.pins()).toHaveLength(1);
  expect(sends).toEqual([]);
  entries.push({ address: "t3", space: "project", tab_name: "Builder", program: { name: "Builder" } });
  expect([...render(view)].join(" ")).toContain("t2 is unavailable");
  click(view, "browser-recipient");
  click(view, "browser-recipient-t3");
  expect([...render(view)].join(" ")).toContain("Builder");
  expect(clickHandlers.has("browser-send")).toBe(false);
  click(view, "browser-assign-notes");
  expect(sends).toEqual([]);
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(true);
});

test("a dismissed recipient or a stale send control cannot submit to a different agent or space", () => {
  const view = open();
  draftNote(view);
  render(view);
  const send = clickHandlers.get("browser-send-note")!;
  expect(send).toBeDefined();
  activeSpace = "other";
  entries.push({ address: "t2", space: "other", program: { name: "Other" }, tab_name: "Other" });
  withCallContext((cx) => send({}, cx));
  expect(sends).toEqual([]);
  activeSpace = "project";
  entries = entries.filter((entry) => entry.space !== "project" || entry.address !== "t2");
  withCallContext((cx) => send({}, cx));
  expect(sends).toEqual([]);
  expect([...render(view)].join(" ")).toContain("Choose another local agent");
  expect(clickHandlers.has("browser-send-note")).toBe(false);
  click(view, "browser-recipient");
  click(view, "browser-recipient-t1");
  expect(render(view).has("Send note to t1")).toBe(true);
  expect(view.noteInput.value()).toBe("Use less padding.");
});

test("a full queue permits a direct note without overwriting queued notes", async () => {
  const view = open();
  for (let i = 0; i < 10; i++) pick(view);
  draftNote(view, "Direct note at capacity.");
  render(view);
  expect(clickHandlers.has("browser-note-add")).toBe(false);
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Direct note at capacity.");
  expect(view.pins()).toHaveLength(10);
});

test("queued notes keep an explicit count and send together only with the batch action", async () => {
  const view = open();
  draftNote(view, "First change.");
  view.noteInput.listeners.get("submit")!({ secondary: true }, cx);
  draftNote(view, "Second change.");
  click(view, "browser-note-add");
  expect(render(view).has("Send 2 queued notes to t2")).toBe(true);
  expect(sends).toEqual([]);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends).toHaveLength(1);
  expect(sends[0][2]).toContain("First change.");
  expect(sends[0][2]).toContain("Second change.");
  expect(view.pins()).toEqual([]);
  expect(render(view).has("2 notes sent to t2.")).toBe(true);
});

test("a reopened queue sends to the displayed agent even if focus shifts before the click", async () => {
  const first = open();
  pick(first);
  focusedAddress = "t1";
  const view = open();
  expect(render(view).has("Send queued note to t2")).toBe(true);
  const send = clickHandlers.get("browser-send")!;
  withCallContext((cx) => send({}, cx));
  await tasks.at(-1);
  expect(sends[0].slice(0, 2)).toEqual(["send", "t2"]);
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
  click(view, "browser-close");
  expect(commands.at(-1)).toEqual({ name: "layout.hide", args: { id: "panel" } });
  panelProps = { browserTab: true };
  click(view, "browser-close");
  expect(commands.at(-1)).toEqual({ name: "tab.close", args: undefined });
});

test("a chosen agent that disappears is not silently replaced, and notes stay in their space", () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  click(view, "browser-recipient");
  click(view, "browser-recipient-t1");
  expect(view.recipient().address).toBe("t1");
  entries = entries.filter(({ address }) => address !== "t1");
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(false);
  expect(sends).toEqual([]);
  expect(view.pins()).toHaveLength(1);
  activeSpace = "another";
  entries.push({ address: "t3", space: "another", tab_name: "t3", program: { name: "t3" } });
  expect(view.pins()).toHaveLength(0);
  expect(view.recipient()?.address).toBe("t3");
  activeSpace = "project";
  expect(view.pins()).toHaveLength(1);
  expect(view.recipient()).toBeNull();
  click(view, "browser-recipient");
  click(view, "browser-recipient-t2");
  expect(view.recipient()?.address).toBe("t2");
});

test("a native drag makes a queued region screenshot without sending", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  state.inspecting = true;
  click(view, "browser-inspect");
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "inspect", params: { enabled: true } });
  click(view, "browser-region");
  expect(regionMode).toEqual([true]);
  const rect = { x: 12, y: 21, width: 220, height: 94 };
  view.receive({ event: "region", data: { rect } }, cx);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "screenshot", params: { rect } });
  view.noteInput.set_value("Crop this region.");
  click(view, "browser-note-add");
  expect(view.pins()[0]).toMatchObject({kind: "region", rect, screenshot: "C:/scratch/region.png", note: "Crop this region."});
  expect(sends).toEqual([]);
});

test("an edited queued region can be sent directly without consuming another queued note", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  click(view, "browser-region");
  const rect = { x: 12, y: 21, width: 220, height: 94 };
  view.receive({ event: "region", data: { rect } }, cx);
  await tasks.at(-1);
  view.noteInput.set_value("Unedited crop.");
  click(view, "browser-note-add");
  pick(view);
  click(view, "browser-edit-" + view.pins()[0].id);
  view.noteInput.set_value("Crop just the label.");
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Crop just the label.");
  expect(sends[0][2]).toContain("C:/scratch/region.png");
  expect(sends[0][2]).not.toContain("Unedited crop.");
  expect(view.pins()).toEqual([expect.objectContaining({ kind: "element", note: "Use less padding." })]);
});

test("edit, copy an individual draft without submitting, then send just that note", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  pick(view);
  const id = view.pins()[0].id;
  click(view, "browser-edit-" + id);
  view.noteInput.set_value("Discard this edit.");
  click(view, "browser-note-cancel");
  expect(view.pins()[0].note).toBe("Use less padding.");
  click(view, "browser-edit-" + id);
  view.noteInput.set_value("Change only this one.");
  click(view, "browser-note-add");
  click(view, "browser-select-" + id);
  click(view, "browser-note-all");
  expect(view.batch()).toHaveLength(2);
  click(view, "browser-select-" + id);
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies[0]).toContain("Change only this one.");
  expect(copies[0]).not.toContain("Use less padding.");
  expect(sends).toEqual([]);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Change only this one.");
  expect(sends[0][2]).not.toContain("Use less padding.");
  expect(view.pins()).toHaveLength(1);
  expect(view.pins()[0].note).toEqual("Use less padding.");
  click(view, "browser-remove-" + view.pins()[0].id);
  expect(view.pins()).toEqual([]);
  expect(sends).toHaveLength(1);
});

test("diagnostic buttons load, refresh and close logs, and restart the preview", async () => {
  const view = open();
  view.addressInput.set_value("localhost:5173");
  click(view, "browser-go");
  await tasks.at(-1);
  click(view, "browser-console");
  await tasks.at(-1);
  expect(view.diagnostic).toBe("console");
  click(view, "browser-network");
  await tasks.at(-1);
  expect(view.diagnostic).toBe("network");
  click(view, "browser-refresh-logs");
  await tasks.at(-1);
  click(view, "browser-close-logs");
  expect(view.diagnostic).toBeNull();
  click(view, "browser-restart");
  await tasks.at(-1);
  expect(calls.map((call) => call.method)).toEqual(["navigate", "console", "network", "network", "restart"]);
});
