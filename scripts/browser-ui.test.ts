import { beforeEach, expect, mock, test } from "bun:test";
import { noteMessage, screenshotPaths } from "../defaults/mods/browser/state.js";
import { describeRuntimeError } from "../defaults/mods/browser/runtime-setup.js";
import { deviceGrips } from "../defaults/mods/browser/device.js";
import { readSchemes, readZooms, setScheme, setZoom, stepZoom } from "../defaults/mods/browser/zoom.js";

test("responsive grips use the clipped native projection for the matching viewport", () => {
  const stage = { width: 600, height: 400 }, device = { width: 412, height: 915 };
  const frame = { x: 95, y: 10, width: 410, height: 380 };
  const layout = { ...device, scale: 1, frame };
  const grips = deviceGrips(stage, device, 1, layout);
  expect(grips).toHaveLength(8);
  expect(grips.find(grip => grip.id === "e")).toMatchObject({ x: 505, y: 10, h: 380 });
  expect(deviceGrips(stage, device, 1, { ...layout, height: 412 }).find(grip => grip.id === "e")?.x).toBe(506);
});

type Call = { method: string; params?: unknown };
let calls: Call[], commands: unknown[], sends: string[][], tasks: Promise<unknown>[];
let submitted: Parameters<typeof noteMessage>[0][];
type GroupRequest = { url: string; selected: { selector: string; selectionId?: string }[] };
type GroupImage = { path: string; width: number; height: number; mimeType: string };
let groupRequests: { tab: string; params: GroupRequest }[];
let groupCapture: (params: GroupRequest) => Promise<GroupImage>;
const crop = (name = "filed", width = 216): GroupImage => ({ path: `C:/scratch/${name}.png`, width, height: 85, mimeType: "image/png" });
let entries: {address: string; space: string; tab_name: string; program: {name: string}; tab?: string; pid?: number}[];
let focusedAddress: string;
let state: Record<string, unknown>, storage: Map<string, string>, bridgeError: Error | null, sendCode: number, stopped: boolean;
let sendWait: Promise<void> | null;
let findReply: (params: any) => unknown;
let opening: {url: string; serial: number; localStartup?: boolean} | undefined, activeSpace: string, panelProps: Record<string, unknown>;
let focusCount: number, timers: ((() => void) & { ms?: number })[];
let hostPanel: { id: string; size: { px: number }; max?: number; min?: number; hidden?: boolean; children?: { id: string; active: string }[] };
type SpaceMock = { active: boolean; id: string; name?: string; machine?: string; tabs?: { id: string; name: string; named: boolean }[] };
let spaceList: SpaceMock[] | null, execReply: ((cmd: string, args: string[]) => { code: number; stdout: string; stderr: string } | undefined) | null;
let regionMode: boolean[], copies: string[], execCalls: { cmd: string; args: string[]; on?: string }[];
let hcCalls: string[][], hcReply: (args: string[]) => { code: number; stdout: string; stderr: string } | undefined;
type ClickHandler = (event: unknown, context: typeof cx) => void;
type SizeHandler = (size: { width: number; height: number }, context: typeof cx) => void;
let clickHandlers: Map<string, ClickHandler>;
let dropHandlers: Map<string, ClickHandler>;
let overlayPointerHandlers: Map<string, ClickHandler>;
let keyHandlers: Map<string, ClickHandler>;
let focusedHandle: object | undefined;
let renderedSvg: Set<string>;
let dockRequests: { tab: string; method: string; params?: unknown }[];
let openDevTools: (tab: string) => Promise<{ surfaceId: string }>;
let setEmulation: (params: unknown) => Promise<unknown>;
let surfaceIds: string[];
let browserFocusIds: string[];
let moveHandlers: Map<string, ClickHandler>;
let renderedText: Set<string>;
let renderedIds: Set<string>;
let renderedLabels: Map<string, string>;
let annotations: { pins: { id: string; number: number }[]; selected: { selector: string }[]; url: string }[];
let renderedSizing: Map<string, Record<string, unknown>>;
let sizeHandlers: Map<string, SizeHandler>;
let keyBindings: {keystroke: string; action: string; context?: string}[];
let actionHandlers: Map<string, ClickHandler>;
let noteKeyContext: string | undefined;
let sharedValues: Map<string, unknown>, overlays: { props: any }[], nextCommands: ((name: string) => void)[], toasts: unknown[];
// Only use cursor styles exposed by the Browser mod's GPUI shell bindings.
// Rust CursorStyle variants are not automatically exposed as builder methods.
const browserCursorMethods = new Set([
  "cursor_pointer", "cursor_col_resize", "cursor_row_resize", "cursor_nwse_resize", "cursor_nesw_resize",
]);
function element(initialId?: string) {
  let id = initialId ?? "";
  const node: any = new Proxy({}, {
    get(_, key) {
      if (typeof key === "string" && key.startsWith("cursor_") && !browserCursorMethods.has(key)) {
        throw new TypeError(`unknown element method \`${key}\``);
      }
      if (key === "when") return (s: boolean, f: (el: any) => any) => s ? f(node) : node;
      if (key === "id") return (value: string) => { id = value; renderedIds.add(value); return node; };
      if (key === "accessibility_label") return (label: string) => { renderedLabels.set(id, label); return node; };
      if (key === "on_click") return (handler: ClickHandler) => { clickHandlers.set(id, handler); return node; };
      if (key === "on_drop") return (handler: ClickHandler) => { dropHandlers.set(id, handler); return node; };
      if (key === "on_size_change") return (handler: SizeHandler) => {
        sizeHandlers.set(id, handler);
        return node;
      };
      if (key === "on_mouse_move") return (handler: ClickHandler) => { moveHandlers.set(id, handler); return node; };
      if (key === "on_mouse_down" || key === "on_mouse_up") return (button: string, handler: ClickHandler) => {
        overlayPointerHandlers.set(`${id}:${key}:${button}`, handler);
        return node;
      };
      if (key === "on_scroll_wheel") return (handler: ClickHandler) => {
        overlayPointerHandlers.set(`${id}:wheel`, handler);
        return node;
      };
      if (key === "on_key_down") return (handler: ClickHandler) => { keyHandlers.set(id, handler); return node; };
      if (key === "on_action") return (action: string, handler: ClickHandler) => { actionHandlers.set(action, handler); return node; };
      if (key === "key_context") return (context: string) => { if (context !== "KavexBrowserAddress") noteKeyContext = context; return node; };
      if (key === "child") return (value: unknown) => { if (typeof value === "string") renderedText.add(value); return node; };
      if (typeof key === "string" && ["absolute", "bg", "border_1", "w", "h", "top", "bottom", "max_w", "max_h", "size_full", "flex_none", "tab_index", "text_color", "overflow_y_scrollbar"].includes(key)) {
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
  placeholder: string;
  listeners = new Map<string, Function>();
  constructor(options: {value?: string; placeholder?: string}) { this.v = options.value ?? ""; this.placeholder = options.placeholder ?? ""; }
  static new(options: {value?: string; placeholder?: string}) { return new Field(options); }
  on(event: string, fn: Function) { this.listeners.set(event, fn); }
  value() { return this.v; }
  set_value(v: string) { this.v = v; }
  focus() {}
  set_selected_range() {}
}
type Token = { id: string; text: string; label: string };
type Span = { range: { start: number; end: number }; token: Token };
class InlineField extends Field {
  autoGrow?: [number, number];
  set_auto_grow(min: number, max: number) { this.autoGrow = [min, max]; }
  focused = false;
  spans: Span[] = [];
  selection = { start: 0, end: 0 };
  static new(options: {value?: string; placeholder?: string}) { return new InlineField(options); }
  focus() { this.focused = true; }
  content() { return { text: this.v, tokens: this.tokens() }; }
  tokens() { return this.spans.map(span => ({ ...span, range: { ...span.range } })); }
  set_value(value: string | { text: string; tokens: Span[] }) {
    super.set_value(typeof value === "string" ? value : value.text);
    this.spans = typeof value === "string" ? [] : value.tokens;
    this.selection = { start: this.v.length, end: this.v.length };
  }
  set_selected_range(range: { start: number; end: number }) { this.selection = range; }
  replace_with_token(token: Token) { this.apply(token.text, token); }
  replace_range_with_token(range: typeof this.selection, token: Token) {
    this.set_selected_range(range);
    this.replace_with_token(token);
  }
  replace(text: string) { this.apply(text); }
  writeText(text: string) {
    this.set_selected_range({ start: this.spans.at(-1)?.range.end ?? 0, end: this.v.length });
    this.replace(text);
  }
  apply(text: string, token?: Token) {
    const { start, end } = this.selection;
    const delta = text.length - end + start;
    this.spans = this.spans.filter(span => span.range.end <= start || span.range.start >= end)
      .map(span => span.range.start >= end
        ? { token: span.token, range: { start: span.range.start + delta, end: span.range.end + delta } } : span);
    if (token) this.spans.push({ range: { start, end: start + text.length }, token });
    this.spans.sort((a, b) => a.range.start - b.range.start);
    this.v = this.v.slice(0, start) + text + this.v.slice(end);
    this.selection = { start: start + text.length, end: start + text.length };
    this.listeners.get("change")?.({}, cx);
  }
}
// The Browser draws from the window's tokens: give it the Kavex dark theme, flattened as the app does.
const kavex = await Bun.file(new URL("../defaults/themes/kavex.json", import.meta.url)).json();
const colors: Record<string, string> = { background: kavex.background, foreground: kavex.foreground, ...kavex.colors,
  ...Object.fromEntries(kavex.ansi.map((color: string, i: number) => [`ansi${i}`, color])) };
mock.module("gpui-kit", () => ({ View: class {}, div: element, image: element, svg: (path: string) => { renderedSvg.add(path); return element(); } }));
mock.module("gpui-base", () => ({ h_flex: element, v_flex: element, InputState: Field, TextareaState: InlineField,
  Input: { new: () => element("web-address-field") }, Textarea: { new: element } }));
let mockPlatform = "windows", appZoom = 1, windowActive = true, downloadList: unknown[] = [];
mock.module("herdr", () => ({
  settings: () => ({ zoom: appZoom }),
  theme: () => colors, BrowserSurface: { new: (id: string) => { surfaceIds.push(id); return element(id); } },
  browserActivate: (id: string) => `1-${id}`, browserRelease: () => {},
  browserFocus: (id: string) => { focusCount++; browserFocusIds.push(id); },
  browserRegion: (_id: string, active: boolean) => { regionMode.push(active); },
  browserRequest: async (_id: string, method: string, params: unknown) => {
    if (method === "devtoolsOpen" || method === "devtoolsClose") {
      dockRequests.push({ tab: _id, method, ...(params === undefined ? {} : { params }) });
      return method === "devtoolsOpen" ? openDevTools(_id) : null;
    }
    if (method === "screenshot" && (params as GroupRequest)?.selected) {
      groupRequests.push({ tab: _id, params: params as GroupRequest });
      return groupCapture(params as GroupRequest);
    }
    if (method === "annotations") {
      annotations.push(params as (typeof annotations)[number]);
      return null;
    }
    calls.push({ method, params });
    if (bridgeError) throw bridgeError;
    if (method === "emulation") return setEmulation(params);
    if (method === "find") return findReply(params);
    if (method === "downloads") return downloadList;
    if (method === "screenshot") return {path: "C:/scratch/region.png"};
    return method === "console" || method === "network" ? [] : state;
  },
  browserNextEvent: async () => new Promise(() => {}),
  spaces: () => spaceList ?? [{ active: true, id: activeSpace }],
  focused: () => ({ terminal: focusedAddress }),
  agents: () => entries,
  terminals: () => entries,
  panes: () => entries.map(entry => ({ terminal: entry.address, tab: entry.tab })),
  window: () => ({ platform: mockPlatform, active: windowActive }),
  layout: () => ({ id: "root", children: [hostPanel] }),
  props: () => panelProps,
  shared: (key: string) => key === "browser.open" ? opening : sharedValues.get(key),
  setShared: (key: string, value: unknown) => { sharedValues.set(key, value); },
  openOverlay: (overlay: { props: unknown }) => { overlays.push(overlay); },
  nextCommand: () => new Promise<string>(resolve => { nextCommands.push(resolve); }),
  run: (name: string, args: unknown) => { commands.push({ name, args }); },
  exec: async (cmd: string, args: string[] = [], options?: { on?: string }) => {
    execCalls.push({ cmd, args, ...(options?.on ? { on: options.on } : {}) });
    return execReply?.(cmd, args) ?? { code: 0, stdout: "", stderr: "" };
  },
  hc: async (args: string[]) => {
    hcCalls.push(args);
    return hcReply(args) ?? { code: 0, stdout: "{}", stderr: "" };
  },
  notify: (toast: unknown) => { toasts.push(toast); },
}));
mock.module("../defaults/mods/browser/delivery.js", () => ({
  submitBrowserNotes: async (target: { address: string }, notes: Parameters<typeof noteMessage>[0], options?: Parameters<typeof noteMessage>[1]) => {
    const code = sendCode;
    submitted.push(notes);
    sends.push(["send", target.address, noteMessage(notes, options)]);
    if (sendWait) await sendWait;
    if (code) throw new Error("agent is gone");
  },
}));
const { default: Browser } = await import("../defaults/mods/browser/main.js");
const cx = {
  focus_handle: () => { const handle = { focus() { focusedHandle = handle; } }; return handle; },
  spawn: (run: Function) => { tasks.push(run(cx)); },
  bind_keys: (bindings: typeof keyBindings) => keyBindings.push(...bindings),
  timer: { after: (ms: number, f: Function) => { timers.push(Object.assign(() => f(cx), { ms })); } }, notify() {}, stop_propagation: () => { stopped = true; },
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
  dropHandlers.clear();
  sizeHandlers.clear();
  moveHandlers.clear();
  surfaceIds.length = 0;
  overlayPointerHandlers.clear();
  keyHandlers.clear();
  actionHandlers.clear();
  noteKeyContext = undefined;
  renderedText.clear();
  renderedIds.clear();
  renderedLabels.clear();
  renderedSizing.clear();
  renderedSvg.clear();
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
function openMenu(view: any, menu: "settings" | "queue" | "browser") {
  if (view.noteContext().menu === menu) return;
  if (menu === "queue") {
    render(view);
    if (!clickHandlers.has("browser-annotation-queue")) {
      if (view.page.inspecting) {
        openMenu(view, "settings");
        click(view, "browser-annotation-open-queue");
      } else {
        openMenu(view, "browser");
        click(view, "browser-saved-notes");
      }
      return;
    }
  }
  click(view, menu === "browser" ? "browser-overflow" : menu === "settings" ? "browser-annotation-settings"
    : "browser-annotation-queue");
}
// Queue the open comment as a person does: Batch on, then Enter. Batch is left as it was.
function queueDraft(view: any) {
  const batch = view.batchEdits;
  if (!batch) view.toggleBatch(cx);
  noteKey(view, "enter");
  if (!batch) view.toggleBatch(cx);
}
// Notes that wait to be assigned can't go out from Send: it opens the queue that assigns them.
function sendOpensQueue(view: any) {
  render(view);
  click(view, "browser-send");
  expect(view.noteContext().sending).toBeFalsy();
  expect(view.noteContext().menu).toBe("queue");
}
function choose(view: any, address: string) {
  openMenu(view, view.page.inspecting ? "settings" : "browser");
  click(view, "browser-recipient");
  click(view, "browser-recipient-" + address);
  openMenuClose(view);
}
// Device preview and DevTools are in Browser options until they're on; then also in the header.
function tool(view: any, id: string) {
  render(view);
  if (!clickHandlers.has(id)) openMenu(view, "browser");
  return click(view, id);
}
function openMenuClose(view: any) {
  view.key({ key: "escape", modifiers: {} }, cx);
}
function open() { const view = new Browser(); view.init({}, cx); return view; }
function submitAddress(view: any) {
  withCallContext(cx => view.addressInput.listeners.get("submit")({}, cx));
}
function noteKey(view: any, key: "enter" | "shift-enter" | "escape") {
  render(view);
  const binding = keyBindings.find((row) => row.keystroke === key && row.context === noteKeyContext + " > Input");
  const handler = binding && actionHandlers.get(binding.action);
  if (key === "escape") expect(handler).toBeDefined();
  if (handler) withCallContext((cx) => handler({}, cx));
  else {
    // The native Textarea's unbound Enter variants insert a line before emitting submit.
    view.noteInput.replace("\n");
    view.noteInput.listeners.get("submit")?.({ secondary: false, shift: key === "shift-enter" }, cx);
  }
}
function draftNote(view: any, note = "Use less padding.") {
  view.page.inspecting = true;
  view.receive({ event: "selection", data: { kind: "pick", id: "live-action", element: { selector: "#action", tag: "button", text: "Primary action", rect: { x: 12, y: 20, width: 95, height: 28 } }, screenshot: { path: "C:/scratch/action.png" } } }, cx);
  view.noteInput.writeText(note);
}
function liveDraft(view: any, note?: string) {
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  draftNote(view, note);
}
function pickTitle(view: any) {
  view.receive({ event: "selection", data: { kind: "pick", id: "live-title", element: { selector: "#title", tag: "h1", text: "Title", rect: { x: 55, y: 18, width: 190, height: 32 } }, screenshot: { path: "C:/scratch/title.png" } } }, cx);
}
// Alt-click adds an element to the open comment; a plain click after typing starts the next one.
function addTitle(view: any) {
  view.receive({ event: "selection", data: { kind: "pick", id: "live-title", modifiers: { alt: true }, element: { selector: "#title", tag: "h1", text: "Title", rect: { x: 55, y: 18, width: 190, height: 32 } }, screenshot: { path: "C:/scratch/title.png" } } }, cx);
}
function pick(view: any) {
  draftNote(view);
  queueDraft(view);
}
beforeEach(() => {
  appZoom = 1;
  calls = []; commands = []; sends = []; tasks = []; bridgeError = null; sendCode = 0; stopped = false;
  submitted = [];
  groupRequests = [];
  groupCapture = async () => crop();
  sendWait = null;
  opening = undefined; activeSpace = "project"; panelProps = {};
  sharedValues = new Map(); overlays = []; nextCommands = []; toasts = [];
  focusedAddress = "t2";
  focusCount = 0; timers = []; windowActive = true;
  hostPanel = { id: "panel", size: { px: 680 } };
  regionMode = []; copies = []; execCalls = []; spaceList = null; execReply = null;
  hcCalls = []; hcReply = () => ({ code: 2, stdout: "", stderr: "unrecognized subcommand 'forward'" });
  clickHandlers = new Map();
  sizeHandlers = new Map();
  dropHandlers = new Map();
  moveHandlers = new Map();
  surfaceIds = [];
  browserFocusIds = [];
  dockRequests = [];
  openDevTools = async tab => ({ surfaceId: `${tab}:devtools` });
  setEmulation = async () => null;
  findReply = () => ({ matches: 0, active: 0 });
  overlayPointerHandlers = new Map();
  keyHandlers = new Map(); focusedHandle = undefined; renderedSvg = new Set();
  actionHandlers = new Map(); keyBindings = [];
  renderedText = new Set();
  renderedIds = new Set();
  renderedLabels = new Map();
  annotations = [];
  renderedSizing = new Map();
  state = { url: "http://localhost:5173/", title: "Fixture", loading: false, canBack: true, canForward: false, error: null, inspecting: false };
  entries = ["t1", "t2"].map((address) => ({ address, space: "project", tab_name: address, program: {name: address} }));
  storage = new Map();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v) } });
  const session = new Map<string, string>();
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (k: string) => session.get(k) ?? null, setItem: (k: string, v: string) => session.set(k, v) } });
});

test("ordinary browsing has the tab strip and address row on the panel and no duplicate title or diagnostic footer", () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  render(view);
  expect(renderedSizing.get("browser-tabs")).toMatchObject({ h: 34 });
  expect(renderedSizing.get("browser-tabs")?.bg).toBeUndefined();
  expect(renderedSizing.get("browser-toolbar")?.bg).toBeUndefined();
  expect(renderedSizing.get("browser-panel")?.bg).toBe(colors.panel);
  expect(renderedIds.has("browser-address")).toBe(true);
  expect(renderedIds.has("browser-go")).toBe(false);
  expect(renderedIds.has("browser-diagnostics")).toBe(false);
  expect(renderedLabels.get("browser-tab-preview")).toBe("Fixture");
  expect(renderedIds.has("browser-send-split")).toBe(false);
});

test("a mistyped address shows its error under the field and keeps the page", () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  withCallContext(cx => view.go(cx, "ftp://example.test"));
  render(view);
  expect(view.page.error).toBeNull();
  expect(renderedText.has("Use an HTTP or HTTPS address.")).toBe(true);
  expect(renderedText.has("Couldn't open this page")).toBe(false);
  expect(view.addressInput.value()).toBe("ftp://example.test");
  view.addressInput.set_value("http://localhost:5173/");
  view.addressInput.listeners.get("change")({}, cx);
  expect(render(view).has("Use an HTTP or HTTPS address.")).toBe(false);
});

test("the normal toolbar swaps its accessible Design mode action for counted Send", async () => {
  const view = open(), inspect = "browser-design-mode";
  render(view);
  expect(renderedLabels.get(inspect)).toBe("Design mode");
  expect(keyHandlers.has(inspect)).toBe(false);
  expect(clickHandlers.has(inspect)).toBe(false);

  const browsing = state;
  view.receive({ event: "state", data: browsing }, cx);
  expect(render(view).has("Design")).toBe(true);
  expect(renderedSizing.get(inspect)?.tab_index).toBe(0);
  view.chromeWidth = 280;
  expect(render(view).has("Design")).toBe(false);
  expect(renderedSvg.has("mods/workspace-chrome/icons/kx/target.svg")).toBe(true);
  expect(renderedLabels.get(inspect)).toBe("Design mode");
  expect(renderedSizing.get(inspect)?.tab_index).toBe(0);
  state = { ...browsing, inspecting: true };
  withCallContext(cx => keyHandlers.get(inspect)!({ key: "space", modifiers: {} }, cx));
  await tasks.at(-1);
  expect(calls.filter(({ method }) => method === "inspect")).toEqual([{ method: "inspect", params: { enabled: true } }]);
  render(view);
  // The address row stays in Design mode, with Design pressed.
  expect(renderedIds.has(inspect)).toBe(true);
  expect(renderedSizing.get(inspect)?.bg).toBe(colors.accent);

  pick(view);
  await tasks.at(-1);
  view.receive({ event: "state", data: browsing }, cx);
  view.chromeWidth = 512;
  expect(render(view).has("Send")).toBe(true);
  expect(renderedText.has("1")).toBe(true);
  expect(renderedSizing.get("browser-send-split")).toMatchObject({ h: 28, bg: colors.solid });
  expect(renderedIds.has(inspect)).toBe(true);
  // Design mode is the address row's button, not a Browser options row as well.
  openMenu(view, "browser");
  render(view);
  expect(renderedIds.has("browser-inspect")).toBe(false);
  openMenuClose(view);
  withCallContext(cx => view.key({ key: "d", modifiers: { control: true, shift: true } }, cx));
  await tasks.at(-1);
  expect(calls.filter(({ method }) => method === "inspect")).toHaveLength(2);
  expect(sends).toEqual([]);
});

test("browsing uses the design's outline icons and mutes the URL without changing its value", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  render(view);
  // Device preview and DevTools sit in Browser options until they're on.
  expect(renderedIds.has("browser-device") || renderedIds.has("browser-devtools")).toBe(false);
  view.tab.devicePreview = true;
  view.tab.devtoolsWanted = true;
  render(view);
  for (const file of ["zoom", "term", "phone"]) {
    const path = `mods/workspace-chrome/icons/kx/${file}.svg`;
    expect(renderedSvg.has(path)).toBe(true);
    expect(await Bun.file(new URL(`../defaults/${path}`, import.meta.url)).text()).toContain('stroke="currentColor"');
  }
  expect(renderedSizing.get("web-address-field")?.text_color).toBe(colors.text_secondary);
  expect(view.addressInput.value()).toBe(state.url);
  view.addressInput.listeners.get("focus")({}, cx);
  render(view);
  expect(renderedSizing.get("web-address-field")?.text_color).toBe(colors.foreground);
  expect(view.addressInput.value()).toBe(state.url);
});

test("Browser options opens at the top right with the page tools only; Batch stays on the comment", () => {
  const view = open();
  view.tab.started = true;
  view.receive({ event: "state", data: state }, cx);
  openMenu(view, "browser");
  render(view);
  // The card is placed and its rows scroll inside it: a scrollbar wraps the element it's on and
  // keeps only its size, so on the card it dropped the card under the page, at the bottom left.
  expect(renderedSizing.get("browser-annotation-menu")).toMatchObject({ absolute: true, w: 300, flex_none: true });
  expect(renderedSizing.get("browser-annotation-menu")?.overflow_y_scrollbar).toBeUndefined();
  expect(renderedSizing.get("browser-annotation-menu-rows")).toMatchObject({ size_full: true, overflow_y_scrollbar: true });
  expect(["browser-console", "browser-network", "browser-restart"].every((id) => renderedIds.has(id))).toBe(true);
  for (const gone of ["browser-inspect", "browser-batch-edits", "browser-recipient"]) expect(renderedIds.has(gone)).toBe(false);
  expect(renderedText.has("No local agent available")).toBe(false);
  openMenuClose(view);
  // Design mode's menu keeps the recipient for its notes, and Batch is on the comment itself.
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  openMenu(view, "settings");
  render(view);
  expect(renderedIds.has("browser-region")).toBe(true);
  expect(renderedIds.has("browser-batch-edits")).toBe(false);
  openMenuClose(view);
  draftNote(view);
  render(view);
  expect(renderedIds.has("browser-batch-edits")).toBe(true);
});

test("Browser options clears data only through its confirm dialog, then reloads open pages and says so", async () => {
  const view = open();
  timers.shift()!();
  view.tab.started = true;
  view.receive({ event: "state", data: state }, cx);
  const command = async (name: string) => {
    nextCommands.shift()!(name);
    await new Promise(resolve => setTimeout(resolve, 0));
  };
  const ask = (id: string) => {
    openMenu(view, "browser");
    click(view, id);
    const props = overlays.at(-1)!.props;
    expect(props.command.name).toMatch(/^browser\.clear-[0-9a-f-]{36}$/);
    return { props, confirmed: props.command.name.slice("browser.".length) };
  };
  calls = [];
  await command("clear");
  const site = ask("browser-clear-site-data");
  expect(view.noteContext().menu).toBeNull();
  expect(site.props).toMatchObject({ title: "Clear cookies and site data?", danger: true, cancel: { name: "browser.clear-cancel" } });
  await command("clear");
  await command(site.confirmed);
  const cancelled = ask("browser-clear-cache");
  expect(cancelled.props.title).toBe("Clear cache?");
  expect(cancelled.confirmed).not.toBe(site.confirmed);
  await command("clear-cancel");
  await command(cancelled.confirmed);
  expect(calls).toEqual([]);
  await command(ask("browser-clear-cache").confirmed);
  await tasks.at(-1);
  expect(calls).toEqual([{ method: "clearData", params: { data: "cache" } }]);
  expect(toasts).toEqual([{ title: "Cache cleared", level: "success" }]);
  render(view);
  timers.at(-1)!();
  expect(calls.at(-1)).toMatchObject({ method: "reload" });
  const scheduled = timers.length;
  render(view);
  expect(timers).toHaveLength(scheduled);
});

test("a download shows its progress on a card, then Show and Open, and Browser options lists this session's", async () => {
  const view = open();
  timers.shift()!();
  view.tab.started = true;
  view.receive({ event: "state", data: state }, cx);
  const report = { id: 7, name: "report.csv", path: "C:/Users/me/Downloads/report.csv", size: 1500, total: 3000,
    state: "downloading", url: "http://localhost:3000/report.csv" };
  view.receive({ event: "download", data: report }, cx);
  render(view);
  expect(renderedIds.has("browser-download-card")).toBe(true);
  expect(renderedText.has("1.5 KB of 3.0 KB")).toBe(true);
  expect(renderedIds.has("browser-download-open")).toBe(false);
  view.receive({ event: "download", data: { ...report, id: 8, name: "other.zip", size: 10 } }, cx);
  render(view);
  expect(renderedText.has("report.csv")).toBe(true);
  view.receive({ event: "download", data: { ...report, size: 3000, state: "done" } }, cx);
  calls = [];
  click(view, "browser-download-reveal");
  click(view, "browser-download-open");
  expect(renderedText.has("Show in Explorer")).toBe(true);
  expect(calls).toEqual([{ method: "download", params: { id: 7, action: "reveal" } },
    { method: "download", params: { id: 7, action: "open" } }]);
  expect(timers.at(-1)!.ms).toBe(8000);
  timers.at(-1)!();
  render(view);
  expect(renderedIds.has("browser-download-card")).toBe(false);

  downloadList = [{ ...report, size: 3000, state: "done" },
    { id: 6, name: "old.zip", path: "C:/Users/me/Downloads/old.zip", size: 0, state: "failed", error: "Network error" }];
  openMenu(view, "browser");
  click(view, "browser-downloads");
  expect(view.noteContext().menu).toBe("downloads");
  await tasks.at(-1);
  render(view);
  expect(["3.0 KB · Done", "Network error"].every(text => renderedText.has(text))).toBe(true);
  expect(renderedIds.has("browser-download-reveal-6")).toBe(false);
  calls = [];
  click(view, "browser-download-reveal-7");
  expect(calls).toEqual([{ method: "download", params: { id: 7, action: "reveal" } }]);
  downloadList = [];
});

test("keyboard opens Browser options and toggles Device preview at both widths", () => {
  const view = open();
  view.tab.started = true;
  view.receive({ event: "state", data: state }, cx);
  const press = (id: string, key: string) => {
    render(view);
    expect(renderedSizing.get(id)?.tab_index).toBe(0);
    const handler = keyHandlers.get(id);
    expect(handler).toBeDefined();
    withCallContext(cx => handler!({ key, modifiers: {} }, cx));
  };
  press("browser-overflow", "enter");
  press("browser-device", "space");
  expect(view.tab.devicePreview).toBe(true);
  view.chromeWidth = 280;
  press("browser-overflow", "enter");
  timers.at(-1)!();
  expect(focusedHandle).toBe(view.browserMenuFocus);
  view.key({ key: "escape", modifiers: {} }, cx);
  expect(view.noteContext().menu).toBeNull();
  expect(focusedHandle).toBe(view.browserOptionsFocus);
  press("browser-overflow", "enter");
  press("browser-device", "enter");
  expect(view.tab.devicePreview).toBe(false);
  expect(view.noteContext().menu).toBeNull();
  expect(focusedHandle).toBe(view.browserOptionsFocus);
});

test("normal Send split opens the queue independently and keeps routing bound to its tab", async () => {
  const view = open(), first = view.tab;
  pick(view);
  view.page.inspecting = false;
  render(view);
  expect(renderedIds.has("browser-send-split")).toBe(true);
  expect(renderedText.has("1")).toBe(true);
  expect(renderedIds.has("browser-pin-list")).toBe(false);
  const sendFirst = clickHandlers.get("browser-send")!;
  click(view, "browser-annotation-queue");
  expect(render(view).has("1 queued")).toBe(true);
  expect(sends).toEqual([]);
  click(view, "browser-new-tab");
  focusedAddress = "t1";
  render(view);
  expect(renderedIds.has("browser-send-split")).toBe(false);
  withCallContext(cx => sendFirst({}, cx));
  expect(sends).toEqual([]);
  focusedAddress = "t2";
  click(view, "browser-tab-" + first.id);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends.map(send => send[1])).toEqual(["t2"]);
  expect(view.pins()).toEqual([]);
});

test("normal browsing can reopen and save a queued note without sending it", () => {
  const view = open();
  pick(view);
  view.page.inspecting = false;
  const id = view.pins()[0].id;
  openMenu(view, "queue");
  click(view, "browser-edit-" + id);
  render(view);
  expect(renderedLabels.get("browser-batch-edits")).toBe("Batch edits off");
  expect(renderedIds.has("browser-note-dock")).toBe(true);
  expect(renderedIds.has("browser-toolbar")).toBe(true);
  view.noteInput.writeText("Revised from the browsing queue.");
  queueDraft(view);
  expect(view.pins()).toEqual([expect.objectContaining({ id, note: "Revised from the browsing queue." })]);
  expect(sends).toEqual([]);
});

test("Browser can expand the last few pixels and restore the exact dragged width", () => {
  const view = open();
  hostPanel.max = 1600;
  hostPanel.size.px = 1584;
  click(view, "browser-expand");
  expect(commands.at(-1)).toEqual({ name: "layout.resize", args: { id: "panel", px: 1600 } });
  hostPanel.size.px = 1600;
  click(view, "browser-expand");
  expect(commands.at(-1)).toEqual({ name: "layout.resize", args: { id: "panel", px: 1584 } });
});

test("restore still narrows the Browser when the window limit falls below its default width", () => {
  const view = open();
  hostPanel.min = 330;
  hostPanel.max = 620;
  click(view, "browser-expand");
  expect(commands.at(-1)).toEqual({ name: "layout.resize", args: { id: "panel", px: 330 } });
});

test("expand restores the panel width and narrow chrome keeps preview, DevTools, and console actions in overflow", async () => {
  const view = open();
  view.tab.started = true;
  view.receive({ event: "state", data: state }, cx);
  click(view, "browser-expand");
  expect(commands.at(-1)).toEqual({ name: "layout.resize", args: { id: "panel", px: 1200 } });
  hostPanel.size.px = 1200;
  click(view, "browser-expand");
  expect(commands.at(-1)).toEqual({ name: "layout.resize", args: { id: "panel", px: 680 } });
  view.chromeWidth = 280;
  render(view);
  expect(renderedIds.has("browser-address")).toBe(true);
  expect(renderedIds.has("browser-device")).toBe(false);
  expect(renderedIds.has("browser-devtools")).toBe(false);
  expect(renderedIds.has("browser-console")).toBe(false);
  click(view, "browser-overflow");
  tool(view, "browser-device");
  render(view);
  expect(renderedIds.has("browser-device-toolbar")).toBe(true);
  expect(renderedSizing.get("browser-page-frame")?.max_w).toBeUndefined();
  click(view, "browser-overflow");
  render(view);
  expect(renderedLabels.get("browser-devtools")).toBe("DevTools");
  click(view, "browser-console");
  await tasks.at(-1);
  expect(calls.at(-1)).toMatchObject({ method: "console" });
  click(view, "browser-close-logs");
  render(view);
  expect(renderedIds.has("browser-diagnostics")).toBe(false);
  click(view, "browser-new-tab");
  render(view);
  expect(renderedIds.has("browser-device-toolbar")).toBe(false);
});

function liveBrowser() {
  const view = open();
  view.tab.started = true;
  view.receive({ event: "state", data: state }, cx);
  return view;
}

test("responsive toolbar applies CSS dimensions and toggles native display overlays independently", async () => {
  const view = liveBrowser();
  view.chromeWidth = 660;
  tool(view, "browser-device");
  await tasks.at(-1);
  const last = () => calls.filter(call => call.method === "emulation").at(-1)?.params;
  expect(last()).toEqual({ enabled: true, preset: "responsive", width: 412, height: 915, scale: "fit", dpr: 2, touch: true, mobile: true, uaProfile: "android-mobile", xray: false, rulers: false });
  render(view);
  expect(renderedIds.has("browser-device-toolbar")).toBe(true);
  expect(renderedText.has("DPR 2 · Touch")).toBe(true);
  expect(renderedIds.has("browser-device-touch")).toBe(false);
  expect(renderedSizing.get("browser-device-dpr")?.bg).toBeUndefined();
  view.chromeWidth = 540;
  render(view);
  expect(renderedSizing.get("browser-device-preset")?.w).toBe(92);
  expect(renderedText.has("DPR 2 · Touch")).toBe(true);
  expect(renderedLabels.get("browser-device-rulers")).toBe("Rulers");
  expect(surfaceIds).toEqual(["preview"]);
  click(view, "browser-device-xray");
  await tasks.at(-1);
  expect(last()).toMatchObject({ xray: true, rulers: false });
  click(view, "browser-device-rulers");
  await tasks.at(-1);
  expect(last()).toMatchObject({ xray: true, rulers: true });
  render(view);
  expect(renderedSizing.get("browser-device-xray")?.bg).toBe(colors.accent);
  expect(renderedSizing.get("browser-device-rulers")?.bg).toBe(colors.accent);
  click(view, "browser-device-dpr");
  click(view, "browser-device-dpr-touch");
  await tasks.at(-1);
  expect(last()).toMatchObject({ touch: false, mobile: true });
  expect(render(view).has("DPR 2 · Touch off")).toBe(true);
  click(view, "browser-device-dpr");
  click(view, "browser-device-dpr-3");
  await tasks.at(-1);
  expect(last()).toMatchObject({ dpr: 3 });
  tool(view, "browser-device");
  await tasks.at(-1);
  expect(last()).toEqual({ enabled: false });
  tool(view, "browser-device");
  await tasks.at(-1);
  expect(last()).toMatchObject({ enabled: true, dpr: 3, xray: false, rulers: false });
});

test("presets, rotated and edited viewports, and Fit use CSS units independently of zoom", async () => {
  const view = liveBrowser();
  tool(view, "browser-device");
  await tasks.at(-1);
  click(view, "browser-device-preset");
  const presets = ["390 × 844", "402 × 874", "440 × 956", "466 × 678", "951 × 669", "412 × 923", "384 × 832",
    "744 × 1133", "820 × 1180", "1032 × 1376", "1366 × 768", "1920 × 1080"];
  expect([...render(view)].filter(text => presets.includes(text))).toEqual(presets);
  click(view, "browser-device-preset-iphone-duo-open");
  await tasks.at(-1);
  const last = () => calls.filter(call => call.method === "emulation").at(-1)?.params;
  expect(last()).toMatchObject({ width: 951, height: 669, dpr: 3, mobile: true, uaProfile: "iphone-duo" });
  render(view);
  expect(renderedLabels.has("browser-device-width")).toBe(false);
  expect(renderedLabels.has("browser-device-height")).toBe(false);
  click(view, "browser-device-rotate");
  await tasks.at(-1);
  expect(last()).toMatchObject({ width: 669, height: 951 });
  click(view, "browser-device-preset");
  click(view, "browser-device-preset-responsive");
  await tasks.at(-1);
  expect(last()).toMatchObject({ width: 669, height: 951, uaProfile: "android-mobile" });
  view.deviceInputs.width.set_value("infinite");
  withCallContext(cx => view.deviceInputs.width.listeners.get("submit")({}, cx));
  expect(view.deviceInputs.width.value()).toBe("669");
  view.deviceInputs.width.set_value("427.6");
  withCallContext(cx => view.deviceInputs.width.listeners.get("blur")({}, cx));
  await tasks.at(-1);
  expect(last()).toMatchObject({ width: 428, height: 951 });
  view.receive({ event: "emulation-layout", data: { width: 428, height: 951, scale: 0.6638 } }, cx);
  click(view, "browser-device-scale");
  expect(render(view).has("66%")).toBe(true);
  expect(renderedSizing.get("browser-device-menu-scale")).toMatchObject({ absolute: true });
  expect(renderedSizing.get("browser-device-menu-scale")?.overflow_y_scrollbar).toBeUndefined();
  expect(renderedSizing.get("browser-device-menu-list-scale")).toMatchObject({ overflow_y_scrollbar: true });
  expect(["50%", "75%", "100%", "125%", "150%"].every(label => renderedText.has(label))).toBe(true);
  click(view, "browser-device-scale-125");
  await tasks.at(-1);
  expect(last()).toMatchObject({ width: 428, height: 951, scale: 1.25 });
  click(view, "browser-device-preset");
  click(view, "browser-device-preset-desktop");
  await tasks.at(-1);
  expect(last()).toMatchObject({ width: 1080, height: 1920, scale: 1.25, dpr: 0, uaProfile: "none", mobile: false, touch: false });
  for (const [id, dpr, uaProfile] of [["pixel-10", 2.625, "pixel-10"], ["galaxy-s25-ultra", 2.8125, "galaxy-s25-ultra"], ["ipad-air-11", 2, "ipad-air-11"], ["ipad-pro-13", 2, "ipad-pro-13"]]) {
    click(view, "browser-device-preset");
    click(view, "browser-device-preset-" + id);
    await tasks.at(-1);
    expect(last()).toMatchObject({ dpr, uaProfile, touch: true });
  }
});

test("DevTools reserves its measured dock during open without replacing the preview", async () => {
  const view = liveBrowser();
  render(view);
  withCallContext(cx => sizeHandlers.get("browser-viewport")!({ width: 658.4, height: 493.6 }, cx));
  let finish!: (value: { surfaceId: string }) => void;
  openDevTools = () => new Promise(resolve => { finish = resolve; });
  tool(view, "browser-devtools");
  const opening = tasks.at(-1);

  expect(render(view).has("Opening DevTools…")).toBe(true);
  expect(renderedIds.has("browser-devtools-splitter")).toBe(true);
  expect(renderedSizing.get("browser-devtools-dock")?.w).toBeCloseTo(452.4);
  expect(surfaceIds).toEqual(["preview"]);
  expect(dockRequests).toEqual([{ tab: "preview", method: "devtoolsOpen", params: { width: 452, height: 494 } }]);

  // The native surface will use the current layout, even if it changed while opening.
  withCallContext(cx => sizeHandlers.get("browser-viewport")!({ width: 740, height: 520 }, cx));
  finish({ surfaceId: "preview:devtools" });
  await opening;
  expect(render(view).has("Opening DevTools…")).toBe(false);
  expect(renderedSizing.get("browser-devtools-dock")?.w).toBe(500);
  expect(surfaceIds).toEqual(["preview", "preview:devtools"]);
});

test("closing a pending DevTools open immediately restores the unsplit preview", async () => {
  const view = liveBrowser();
  let finish!: (value: { surfaceId: string }) => void;
  openDevTools = () => new Promise(resolve => { finish = resolve; });
  tool(view, "browser-devtools");
  const opening = tasks.at(-1);
  expect(render(view).has("Opening DevTools…")).toBe(true);
  expect(dockRequests).toEqual([{ tab: "preview", method: "devtoolsOpen" }]);
  tool(view, "browser-devtools");
  expect(render(view).has("Opening DevTools…")).toBe(false);
  expect(renderedIds.has("browser-devtools-dock")).toBe(false);
  finish({ surfaceId: "preview:devtools" });
  await opening;
  render(view);
  expect(surfaceIds).toEqual(["preview"]);
  expect(dockRequests.map(request => request.method)).toEqual(["devtoolsOpen", "devtoolsClose"]);
});

test("DevTools keeps the same surface when switching tabs and resizes from the 500 px default", async () => {
  const view = liveBrowser();
  view.chromeWidth = 900;
  tool(view, "browser-device");
  await tasks.at(-1);
  tool(view, "browser-devtools");
  await tasks.at(-1);
  render(view);
  expect(surfaceIds).toEqual(["preview", "preview:devtools"]);
  const width = renderedSizing.get("browser-devtools-dock")?.w as number;
  expect(width).toBe(500);
  const start = overlayPointerHandlers.get("browser-devtools-splitter:on_mouse_down:left")!;
  withCallContext(cx => start({ position: { x: 300 } }, cx));
  render(view);
  const drag = moveHandlers.get("browser-devtools-drag")!;
  withCallContext(cx => drag({ position: { x: 450 } }, cx));
  render(view);
  expect(renderedSizing.get("browser-devtools-dock")?.w).toBe(width - 150);
  withCallContext(cx => overlayPointerHandlers.get("browser-devtools-drag:on_mouse_up:left")!({}, cx));
  const key = (key: string) => {
    render(view);
    withCallContext(cx => keyHandlers.get("browser-devtools-splitter")!({ key }, cx));
    render(view);
    return renderedSizing.get("browser-devtools-dock")?.w;
  };
  expect(key("left")).toBe(360);
  expect(key("right")).toBe(350);
  expect(key("home")).toBe(200);
  expect(key("end")).toBe(694);
  expect(open().dockWidth).toBe(694);
  view.receive({ event: "emulation-layout", data: { width: 412, height: 915, scale: 0.43 } }, cx);
  click(view, "browser-device-scale");
  expect(render(view).has("43%")).toBe(true);
  click(view, "browser-new-tab");
  await Promise.resolve();
  expect(dockRequests).toEqual([{ tab: "preview", method: "devtoolsOpen" }]);
  render(view);
  expect(surfaceIds).toEqual([]);
  click(view, "browser-tab-preview");
  render(view);
  expect(surfaceIds).toEqual(["preview", "preview:devtools"]);
  expect(renderedIds.has("browser-device-toolbar")).toBe(true);
});

test("a late or failed DevTools open never mounts on another tab, and frontend close removes the dock", async () => {
  const view = liveBrowser();
  let finish!: (value: { surfaceId: string }) => void;
  openDevTools = () => new Promise(resolve => { finish = resolve; });
  tool(view, "browser-devtools");
  const opening = tasks.at(-1);
  click(view, "browser-new-tab");
  finish({ surfaceId: "preview:devtools" });
  await opening;
  expect(render(view).has("Opening DevTools…")).toBe(false);
  expect(renderedIds.has("browser-devtools-dock")).toBe(false);
  expect(surfaceIds).toEqual([]);
  click(view, "browser-tab-preview");
  render(view);
  expect(surfaceIds).toEqual(["preview", "preview:devtools"]);
  tool(view, "browser-devtools");
  await tasks.at(-1);
  openDevTools = async () => { throw new Error("DevTools cannot attach"); };
  tool(view, "browser-devtools");
  await tasks.at(-1);
  expect(render(view).has("DevTools cannot attach")).toBe(true);
  expect(renderedIds.has("browser-devtools-dock")).toBe(false);
  expect(surfaceIds).toEqual(["preview"]);
  openDevTools = async tab => ({ surfaceId: `${tab}:devtools` });
  tool(view, "browser-devtools");
  await tasks.at(-1);
  view.receive({ event: "devtools", data: { open: false } }, cx);
  render(view);
  expect(surfaceIds).toEqual(["preview"]);
});

test("chrome and guest DevTools shortcuts toggle the active inspector and focus a keyboard open", async () => {
  const view = liveBrowser();
  withCallContext(cx => view.key({ key: "F12", modifiers: {} }, cx));
  await tasks.at(-1);
  timers.at(-1)!();
  expect(browserFocusIds.at(-1)).toBe("preview:devtools");
  view.receive({ event: "shortcut", data: { key: "devtools" } }, cx);
  await tasks.at(-1);
  timers.at(-1)!();
  expect(browserFocusIds.at(-1)).toBe("preview");
  render(view);
  expect(surfaceIds).toEqual(["preview"]);
  withCallContext(cx => view.key({ key: "I", modifiers: { control: true, shift: true } }, cx));
  await tasks.at(-1);
  render(view);
  expect(surfaceIds).toEqual(["preview", "preview:devtools"]);
});

test("macOS Browser shortcuts open/close Browser tabs, navigate back/forward, and support Cmd+Opt+I", async () => {
  const prevPlatform = mockPlatform;
  mockPlatform = "macos";
  try {
    const view = liveBrowser();
    view.page.canBack = true;
    view.page.canForward = true;

    // Cmd+Opt+I toggles DevTools on macOS.
    withCallContext(cx => view.key({ key: "i", modifiers: { platform: true, alt: true } }, cx));
    await tasks.at(-1);
    expect(view.tab.devtoolsWanted).toBe(true);
    withCallContext(cx => view.key({ key: "i", modifiers: { platform: true, alt: true } }, cx));
    await tasks.at(-1);
    expect(view.tab.devtoolsWanted).toBe(false);

    // Cmd+[ and Cmd+] (plus surface "back"/"forward" shortcuts) navigate history.
    withCallContext(cx => view.key({ key: "[", modifiers: { platform: true } }, cx));
    await tasks.at(-1);
    expect(calls.at(-1)?.method).toBe("back");
    view.page.canForward = true;
    view.receive({ event: "shortcut", data: { key: "forward" } }, cx);
    await tasks.at(-1);
    expect(calls.at(-1)?.method).toBe("forward");

    // Cmd+T opens a new Browser tab; Cmd+W closes the current Browser tab (never the Kavex agent tab).
    expect(view.tabs.length).toBe(1);
    view.receive({ event: "shortcut", data: { key: "t" } }, cx);
    expect(view.tabs.length).toBe(2);
    withCallContext(cx => view.key({ key: "w", modifiers: { platform: true } }, cx));
    expect(view.tabs.length).toBe(1);
  } finally {
    mockPlatform = prevPlatform;
  }
});

test("Responsive has eight grips and dragging a corner resizes both CSS axes around the center", async () => {
  const view = liveBrowser();
  view.previewSize = { width: 900, height: 1000 };
  tool(view, "browser-device");
  await tasks.at(-1);
  view.receive({ event: "emulation-layout", data: { width: 412, height: 915, scale: 1 } }, cx);
  render(view);
  const axes = ["n", "ne", "e", "se", "s", "sw", "w", "nw"];
  expect(axes.every(axis => renderedIds.has("browser-device-grip-" + axis))).toBe(true);
  withCallContext(cx => overlayPointerHandlers.get("browser-device-grip-se:on_mouse_down:left")!({ position: { x: 600, y: 900 } }, cx));
  render(view);
  withCallContext(cx => moveHandlers.get("browser-device-drag")!({ position: { x: 615, y: 920 } }, cx));
  await tasks.at(-1);
  expect(calls.at(-1)?.params).toMatchObject({ width: 442, height: 955 });
  render(view);
  withCallContext(cx => overlayPointerHandlers.get("browser-device-drag:on_mouse_up:left")!({}, cx));
  view.deviceInputs.width.set_value("-500");
  withCallContext(cx => view.deviceInputs.width.listeners.get("submit")({}, cx));
  await tasks.at(-1);
  expect(calls.at(-1)?.params).toMatchObject({ width: 50, height: 955 });
  click(view, "browser-device-preset");
  click(view, "browser-device-preset-ipad-mini");
  render(view);
  expect(axes.some(axis => renderedIds.has("browser-device-grip-" + axis))).toBe(false);
});

test("manual emulation projects a Design Mode card into the visible preview, never its clipped content", () => {
  const view = liveBrowser();
  const device = view.tab.device;
  view.tab.device = { ...device, width: 600, height: 800, scale: 1.25 };
  view.tab.devicePreview = true;
  view.previewSize = { width: 460, height: 500 };
  view.page.inspecting = true;
  view.receive({ event: "selection", data: {
    kind: "pick", url: state.url, viewport: { width: 600, height: 800 },
    element: { tag: "button", selector: "#offscreen", rect: { x: 550, y: 100, width: 40, height: 32 } },
  } }, cx);
  render(view);
  expect(renderedIds.has("browser-note-dock")).toBe(true);
  view.receive({ event: "selection", data: {
    kind: "anchor", viewport: { width: 600, height: 800 },
    element: { tag: "button", selector: "#offscreen", rect: { x: 105, y: 160, width: 40, height: 32 } },
  } }, cx);
  render(view);
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
});

test("rapid responsive changes apply the latest full profile after a slow request", async () => {
  const view = liveBrowser();
  let finish!: (value: unknown) => void;
  setEmulation = () => new Promise(resolve => { finish = resolve; });
  tool(view, "browser-device");
  const applying = tasks.at(-1);
  click(view, "browser-device-rotate");
  click(view, "browser-device-rulers");
  tool(view, "browser-device");
  expect(calls.filter(call => call.method === "emulation")).toHaveLength(1);
  setEmulation = async () => null;
  finish(null);
  await applying;
  expect(calls.filter(call => call.method === "emulation").map(call => call.params)).toEqual([
    expect.objectContaining({ enabled: true, width: 412, height: 915 }), { enabled: false },
  ]);
});

test("direct filing takes one fresh crop after resize and debounces duplicate Enter", async () => {
  const view = open();
  liveDraft(view);
  expect(groupRequests).toEqual([]);
  let finish!: (image: GroupImage) => void;
  groupCapture = () => new Promise(resolve => { finish = resolve; });
  view.previewSize = { width: 720, height: 480 };
  noteKey(view, "enter");
  await Promise.resolve();
  const filing = tasks.at(-1);
  view.previewSize = { width: 950, height: 600 };
  noteKey(view, "enter");
  expect(sends).toEqual([]);
  expect(groupRequests).toEqual([{ tab: view.tab.id, params: { url: state.url, selected: [{ selector: "#action", selectionId: "live-action" }] } }]);
  const fresh = crop("after-resize", 302);
  finish(fresh);
  await filing;
  expect(submitted).toHaveLength(1);
  expect(submitted[0][0]).toMatchObject({ groupScreenshot: fresh, note: "Use less padding." });
  expect(screenshotPaths(submitted[0])).toEqual([fresh.path]);
  expect(sends[0][2]).not.toContain("action.png");
});

test("batch filing stores one union for two chips; reopen and header Send reuse it", async () => {
  const view = open();
  liveDraft(view, "Line up both elements.");
  addTitle(view);
  view.toggleBatch(cx);
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(groupRequests).toEqual([{ tab: view.tab.id, params: { url: state.url, selected: [
    { selector: "#action", selectionId: "live-action" }, { selector: "#title", selectionId: "live-title" },
  ] } }]);
  expect(sends).toEqual([]);
  const persisted = storage.get("browser.notes")!;
  expect(persisted).not.toContain("action.png");
  expect(persisted).not.toContain("title.png");
  expect(JSON.parse(persisted).project[0]).toMatchObject({ groupScreenshot: crop() });
  const reopened = open();
  reopened.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  const id = reopened.pins()[0].id;
  reopened.receive({ event: "annotation-open", data: { id } }, cx);
  reopened.noteInput.writeText("Keep their spacing consistent.");
  noteKey(reopened, "enter");
  expect(groupRequests).toHaveLength(1);
  expect(screenshotPaths(reopened.pins())).toEqual([crop().path]);
  click(reopened, "browser-send");
  await tasks.at(-1);
  expect(groupRequests).toHaveLength(1);
  expect(submitted).toHaveLength(1);
  expect(screenshotPaths(submitted[0])).toEqual([crop().path]);
  expect(sends[0][2]).toContain("#action");
  expect(sends[0][2]).toContain("#title");
  expect(sends[0][2]).toContain("Keep their spacing consistent.");
});

test("failed group capture still sends both elements and never falls back to pick previews", async () => {
  const view = open();
  liveDraft(view);
  addTitle(view);
  groupCapture = async () => { throw new Error("The selected elements are no longer visible."); };
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(groupRequests).toHaveLength(1);
  expect(submitted).toHaveLength(1);
  expect(submitted[0][0]).toMatchObject({ groupScreenshot: null });
  expect(screenshotPaths(submitted[0])).toEqual([]);
  expect(sends[0][2]).toContain("#action");
  expect(sends[0][2]).toContain("#title");
  expect(sends[0][2]).not.toContain(".png");
});

test("a late crop from a tab switched away from cannot dispatch its direct draft", async () => {
  const view = open();
  liveDraft(view);
  const original = view.tab;
  let finish!: (image: GroupImage) => void;
  groupCapture = () => new Promise(resolve => { finish = resolve; });
  noteKey(view, "enter");
  await Promise.resolve();
  const filing = tasks.at(-1);
  view.addTab(cx, true);
  draftNote(view, "Only in the new tab.");
  view.selectTab(original, cx);
  expect(groupRequests).toHaveLength(1);
  finish(crop("stale"));
  await filing;
  expect(sends).toEqual([]);
  expect(view.draftPin().note).toBe("Use less padding.");
});

test("a same-URL reload drops a late queued crop but saves the note and both chips", async () => {
  const view = open();
  liveDraft(view);
  addTitle(view);
  let finish!: (image: GroupImage) => void;
  groupCapture = () => new Promise(resolve => { finish = resolve; });
  view.toggleBatch(cx);
  noteKey(view, "enter");
  const filing = tasks.at(-1);
  view.receive({ event: "state", data: { ...state, inspecting: true, loading: true } }, cx);
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  finish(crop("old-document"));
  await filing;
  expect(groupRequests).toHaveLength(1);
  expect(view.pins()).toEqual([expect.objectContaining({ groupScreenshot: null, elements: [
    expect.objectContaining({ selector: "#action" }), expect.objectContaining({ selector: "#title" }),
  ] })]);
  expect(storage.get("browser.notes")).not.toContain("old-document.png");
  expect(sends).toEqual([]);
});

test("changing chips on a saved note replaces its image, and batch sends one crop per note", async () => {
  const view = open();
  liveDraft(view);
  view.toggleBatch(cx);
  groupCapture = async () => crop(`filed-${groupRequests.length}`);
  noteKey(view, "enter");
  await tasks.at(-1);
  const id = view.pins()[0].id;
  view.receive({ event: "annotation-open", data: { id } }, cx);
  addTitle(view);
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ id, number: 1, groupScreenshot: crop("filed-2") })]);
  expect(groupRequests[1].params.selected).toHaveLength(2);
  draftNote(view, "Second note with its own crop.");
  noteKey(view, "enter");
  await tasks.at(-1);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(groupRequests).toHaveLength(3);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toHaveLength(2);
  expect(screenshotPaths(submitted[0])).toEqual([crop("filed-2").path, crop("filed-3").path]);
  expect(view.pins()).toEqual([]);
});

test("design mode replaces browsing chrome with a compact one-line editor", () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "selection", data: { kind: "pick", viewport: view.previewSize,
    element: { selector: "main > section > p", tag: "p", rect: { x: 35, y: 70, width: 200, height: 35 } },
  } }, cx);
  // The hint is drawn in runs, its key words bold.
  expect([...render(view)].join("")).toContain("Hold Ctrl to use page · Esc to cancel");
  expect(renderedText.has("Describe the change")).toBe(true);
  // The prompt holds Batch and its send button, and no options menu of its own.
  expect(renderedIds.has("browser-batch-edits")).toBe(true);
  expect(renderedIds.has("browser-note-options")).toBe(false);
  expect(renderedIds.has("browser-tabs")).toBe(true);
  expect(renderedIds.has("browser-design-frame")).toBe(true);
  expect(renderedText.has("main > section > p")).toBe(false);
  expect(clickHandlers.has("browser-note-cancel")).toBe(true);
  expect(renderedIds.has("browser-note-copy")).toBe(false);
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
  expect(renderedIds.has("browser-note-compact")).toBe(true);
});

test("page picks keep the same editor, replace an empty draft, and distinguish Shift and Alt", async () => {
  const view = open();
  draftNote(view, "");
  const input = view.noteInput;
  const pick = (selector: string, modifiers = {}) => view.receive({ event: "selection", data: {
    kind: "pick", modifiers, element: { selector, tag: "p", rect: { x: 14, y: 40, width: 120, height: 70 } },
  } }, cx);
  const keys = () => view.draftPin().elements.map((pin: { selector: string }) => pin.selector);
  pick("#replacement");
  expect(view.noteInput).toBe(input);
  expect(keys()).toEqual(["#replacement"]);
  pick("#other", { shift: true });
  pick("#other", { alt: true });
  expect(keys()).toEqual(["#replacement", "#other"]);
  pick("#other", { shift: true });
  expect(keys()).toEqual(["#replacement"]);
  input.replace("change the color");
  pick("#replacement");
  expect(keys()).toEqual(["#replacement"]);
  // Once there's text, a plain click elsewhere starts the next comment and saves this one.
  pick("#other");
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ selector: "#replacement", note: "change the color" })]);
  expect(keys()).toEqual(["#other"]);
  expect(view.draftPin().note).toBe("");
});

test("a caret pick inserts an atomic chip in the comment and sends the ordered runs once", async () => {
  const view = open();
  draftNote(view, "change the color later");
  const input = view.noteInput;
  const caret = input.value().indexOf(" later");
  input.set_selected_range({ start: caret, end: caret });
  view.receive({ event: "selection", data: { id: "node-main", kind: "pick", modifiers: { alt: true },
    element: { selector: "main", tag: "main", text: "Kavex Browser preview" },
  } }, cx);
  const note = view.draftPin();
  const [action, main] = note.elements;
  expect(note.commentRich).toEqual([
    { type: "element", elementId: action.id }, { type: "text", text: "change the color" },
    { type: "element", elementId: main.id }, { type: "text", text: " later" },
  ]);
  expect(main.selectionId).toBe("node-main");
  noteKey(view, "enter");
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(submitted).toHaveLength(1);
  expect(submitted[0]).toHaveLength(1);
  expect(submitted[0][0].commentRich).toEqual(note.commentRich);
  expect(submitted[0][0].note).toBe("change the color later");
  expect(sends[0][2]).toMatch(/change the color.*(?:main|Kavex Browser preview).* later/);
});

test("picking with highlighted comment text inserts a chip without replacing the words", () => {
  const view = open();
  draftNote(view, "Keep 🚀 these words.");
  const input = view.noteInput;
  const start = input.value().indexOf("these");
  input.set_selected_range({ start, end: start + "these".length });
  view.receive({ event: "selection", data: { kind: "pick", modifiers: { alt: true }, element: { selector: "main", tag: "main" } } }, cx);
  const note = view.draftPin();
  expect(note.commentRich.slice(1)).toEqual([
    { type: "text", text: "Keep 🚀 " }, { type: "element", elementId: note.elements[1].id },
    { type: "text", text: "these words." },
  ]);
  expect(note.note).toBe("Keep 🚀 these words.");
  expect(input.selection).toEqual({ start: start + 1, end: start + 1 });
});

test("a saved mixed comment reopens with the chips in place and can remove one without losing text", () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  draftNote(view, "Use the same color as ");
  view.receive({ event: "selection", data: { kind: "pick", modifiers: { alt: true }, element: { selector: "main", tag: "main" } } }, cx);
  const saved = view.draftPin();
  const repeated = saved.elements[1];
  view.toggleBatch(cx);
  noteKey(view, "enter");
  draftNote(view, "");
  view.receive({ event: "annotation-open", data: { id: saved.id } }, cx);
  const input = view.noteInput;
  expect(view.draftPin().commentRich).toEqual(saved.commentRich);
  const span = input.tokens().find((item: Span) => item.token.id === repeated.id);
  input.set_selected_range(span.range);
  input.replace("");
  expect(view.draftPin().elements.map((pin: { selector: string }) => pin.selector)).toEqual(["#action"]);
  expect(view.draftPin().note).toBe("Use the same color as");
  expect(sends).toEqual([]);
});

test("a Batch edits click over a heading files only the paragraph and its crop", async () => {
  const view = open();
  view.previewSize = { width: 512, height: 760 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  const viewport = view.previewSize;
  const paragraph = { kind: "pick", id: "paragraph", viewport, element: {
    selector: "main > p", tag: "p", rect: { x: 31, y: 171, width: 450, height: 51 },
  } };
  const heading = { kind: "pick", id: "heading", viewport, element: {
    selector: "main > section > h2", tag: "h2", rect: { x: 31, y: 285, width: 450, height: 38 },
  } };
  view.receive({ event: "selection", data: paragraph }, cx);
  view.noteInput.writeText("Change the paragraph color");
  const bubble = (id: string, event: string, page: () => void) => {
    const handler = overlayPointerHandlers.get(`${id}:${event}`);
    let stopped = false;
    withCallContext(cx => handler?.({}, cx), { ...cx, stop_propagation: () => { stopped = true; } });
    if (!stopped) page();
    return stopped;
  };

  render(view);
  const editor = "browser-anchored-editor";
  expect(renderedIds.has(editor)).toBe(true);
  // GPUI's children handle the interaction first, then the floating card,
  // then the BrowserSurface behind it if propagation is still enabled.
  const pagePress = !bubble(editor, "on_mouse_down:left", () => {});
  click(view, "browser-batch-edits");
  const pageRelease = !bubble(editor, "on_mouse_up:left", () => {
    if (pagePress) view.receive({ event: "selection", data: heading }, cx);
  });
  expect(bubble(editor, "wheel", () => {})).toBe(true);
  groupCapture = async ({ selected }) => selected.length === 1
    ? { ...crop("paragraph"), width: 450, height: 51 }
    : { ...crop("wrong-union"), width: 451, height: 152 };
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(groupRequests.at(-1)?.params.selected).toEqual([{ selector: "main > p", selectionId: "paragraph" }]);
  expect(view.pins()).toEqual([expect.objectContaining({
    note: "Change the paragraph color", elements: [expect.objectContaining({ tag: "p" })],
    groupScreenshot: { ...crop("paragraph"), width: 450, height: 51 },
  })]);
  expect(pagePress).toBe(false);
  expect(pageRelease).toBe(false);

  openMenu(view, "queue");
  render(view);
  for (const button of ["left", "middle", "right"]) {
    expect(bubble("browser-annotation-menu", `on_mouse_down:${button}`, () => {})).toBe(true);
    expect(bubble("browser-annotation-menu", `on_mouse_up:${button}`, () => {})).toBe(true);
  }
  expect(bubble("browser-annotation-menu", "wheel", () => {})).toBe(true);
  openMenuClose(view);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends).toHaveLength(1);
  expect(sends[0][2].match(/```browser_element\b/g)).toHaveLength(1);
  expect(sends[0][2]).not.toContain("Garden journal");
  expect(screenshotPaths(submitted[0])).toEqual([crop("paragraph").path]);
  view.receive({ event: "selection", data: paragraph }, cx);
  view.noteInput.writeText("Align these elements");
  // A click outside the floating card still reaches the page: it saves this comment and starts
  // the heading's own.
  render(view);
  expect(bubble("browser-page-frame", "on_mouse_down:left", () => {})).toBe(false);
  bubble("browser-page-frame", "on_mouse_up:left", () => view.receive({ event: "selection", data: heading }, cx));
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ note: "Align these elements" })]);
  expect(view.draft.elements.map((pin: { tag: string }) => pin.tag)).toEqual(["h2"]);
});

test("clicking Batch edits restores editor focus without moving the caret or selection", async () => {
  const view = open();
  liveDraft(view, "Move the button.");
  const input: InlineField = view.noteInput;
  for (const range of [{ start: 6, end: 6 }, { start: 6, end: 9 }, { start: 10, end: 10 }]) {
    input.set_selected_range(range);
    input.focused = false; // The button's pointer press has moved focus off the editor.
    click(view, "browser-batch-edits");
    expect(view.noteInput).toBe(input);
    expect(input.focused).toBe(true);
    expect(input.selection).toEqual(range);
  }
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ note: "Move the button." })]);
  expect(sends).toEqual([]);
});

test("batch preference persists and Enter and + create numbered pins for this page", async () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  expect(view.batchEdits).toBe(false);
  draftNote(view, "First queued comment.");
  click(view, "browser-batch-edits");
  expect(storage.get("browser.batch-edits")).toBe("true");
  noteKey(view, "enter");
  await tasks.at(-1);
  draftNote(view, "Second queued comment.");
  click(view, "browser-note-add");
  await tasks.at(-1);
  expect(sends).toEqual([]);
  const firstPage = view.page.url;
  expect(annotations.at(-1)).toMatchObject({ url: firstPage, selected: [], pins: [{ number: 1 }, { number: 2 }] });
  const pin = view.pins()[1];
  view.receive({ event: "annotation-open", data: { id: pin.id } }, cx);
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("Second queued comment.");
  view.cancelNote(cx);
  view.receive({ event: "state", data: { ...state, inspecting: true, url: "http://localhost:5173/elsewhere" } }, cx);
  expect(annotations.at(-1)?.pins).toEqual([]);
  view.receive({ event: "annotation-open", data: { id: pin.id } }, cx);
  expect(view.draft).toBeNull();
  expect(open().batchEdits).toBe(true);
});

test("clicking + with Batch on queues the note using a live event context after render returns", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.receive({ event: "selection", data: { kind: "pick", element: { selector: "#action", tag: "button" } } }, cx);
  view.noteInput.writeText("Use less padding.");
  view.toggleBatch(cx);
  expect(click(view, "browser-note-add")).toBeGreaterThan(0);
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ selector: "#action", note: "Use less padding." })]);
  expect(view.draft).toBeNull();
  expect(sends).toEqual([]);
});

test("a blank tab and the focused address list running servers, nearest first, and poll only while shown", async () => {
  mockPlatform = "macos";
  try {
    hostPanel.children = [{ id: "panel-body", active: "browser" }];
    spaceList = [{ active: true, id: "project", name: "web", tabs: [{ id: "tab-a", name: "1", named: false }] },
      { active: false, id: "api", name: "api", tabs: [{ id: "tab-b", name: "Server", named: true }] }];
    entries = [{ address: "t2", space: "project", tab: "tab-a", tab_name: "web", program: { name: "zsh" }, pid: 100 },
      { address: "t7", space: "api", tab: "tab-b", tab_name: "Server", program: { name: "zsh" }, pid: 200 }];
    const lsof = ["p300", "cnode", "f20", "n127.0.0.1:8080", "p301", "cnode", "f21", "n*:5173", "f22", "n[::1]:5173",
      "p302", "cPython", "f3", "n*:3000", "p303", "cclaude", "f9", "n127.0.0.1:63086",
      "p305", "cpython3.11", "f3", "n127.0.0.1:63097", "p306", "cnode", "f4", "n*:51000",
      "p307", "ccom.docker.backend", "f5", "n*:8081", "f6", "n*:35496"].join("\n");
    const args = "  305 /home/me/.claude/plugins/ida-pro-mcp/.venv/bin/python -m server\n  306 node /work/web/node_modules/.bin/vite --port 51000\n";
    const docker = "admin\tphpmyadmin/phpmyadmin\t0.0.0.0:8081->80/tcp\nweb-db-1\tpostgres:16\t0.0.0.0:35496->5432/tcp\n";
    execReply = (cmd, argv) => cmd === "/usr/sbin/lsof" ? { code: 0, stdout: lsof, stderr: "" }
      : cmd === "docker" ? { code: 0, stdout: docker, stderr: "" }
      : cmd === "ps" && argv[0] === "-o" ? { code: 0, stdout: args, stderr: "" }
      : cmd === "ps" ? { code: 0, stdout: "  300   200\n  301   150\n  150   100\n  302     1\n  305   100\n  306   150\n", stderr: "" } : undefined;
    const view = open();
    timers.shift()!();
    render(view);
    expect(timers).toHaveLength(1);
    timers.shift()!();
    await tasks.at(-1);
    expect(execCalls.map(call => call.cmd)).toEqual(["/usr/sbin/lsof", "docker", "ps", "ps"]);
    expect(execCalls[3].args).toEqual(["-o", "pid=,args=", "-p", "306,305"]);
    expect(timers.map(timer => timer.ms)).toEqual([3000]);
    render(view);
    expect([...renderedIds].filter(id => id.startsWith("browser-server-start-")))
      .toEqual(["browser-server-start-5173", "browser-server-start-51000", "browser-server-start-8080", "browser-server-start-3000", "browser-server-start-8081"]);
    expect(renderedLabels.get("browser-server-start-8080")).toBe("Open localhost:8080, node, api · Server");
    expect(renderedLabels.get("browser-server-start-8081")).toBe("Open localhost:8081, admin, Docker");
    expect(renderedLabels.get("browser-server-start-5173")).toBe("Open localhost:5173, node, web");

    hostPanel.hidden = true;
    timers.shift()!();
    expect(execCalls).toHaveLength(4);
    expect(timers).toHaveLength(0);
    hostPanel.hidden = false;
    render(view);
    expect(timers).toHaveLength(1);
    windowActive = false;
    timers.shift()!();
    await tasks.at(-1);
    expect(execCalls).toHaveLength(7);
    expect(timers.map(timer => timer.ms)).toEqual([15000]);
    render(view);
    windowActive = true;
    render(view);
    expect(timers.map(timer => timer.ms)).toEqual([15000, 0]);
    timers.shift()!();
    expect(execCalls).toHaveLength(7);
    timers.length = 0;

    withCallContext(cx => overlayPointerHandlers.get("browser-server-start-8080:on_mouse_up:middle")!({}, cx));
    withCallContext(cx => clickHandlers.get("browser-server-start-3000")!({ modifiers: { platform: true } }, cx));
    expect(view.tabs.map((tab: { lastAddress: string }) => tab.lastAddress)).toEqual(["", "http://localhost:8080/", "http://localhost:3000/"]);
    expect(view.tab).toBe(view.tabs[0]);
    click(view, "browser-server-start-5173");
    expect(view.tab.lastAddress).toBe("http://localhost:5173/");
    expect(calls.filter(call => call.method === "navigate").map(call => call.params))
      .toEqual(["8080", "3000", "5173"].map(port => ({ url: `http://localhost:${port}/` })));

    const addressKey = (keystroke: string) => {
      render(view);
      const binding = keyBindings.find(row => row.keystroke === keystroke && row.context === "KavexBrowserAddress > Input")!;
      withCallContext(cx => actionHandlers.get(binding.action)!({}, cx));
    };
    withCallContext(cx => view.addressInput.listeners.get("focus")({}, cx));
    render(view);
    expect(renderedIds.has("browser-server-menu-5173")).toBe(true);
    addressKey("up"); addressKey("down"); addressKey("down"); addressKey("down");
    render(view);
    expect(renderedSizing.get("browser-server-menu-8080")?.bg).toBe(view.themeLook().pill);
    expect(renderedSizing.get("browser-server-menu-5173")?.bg).toBeUndefined();
    addressKey("enter");
    expect(view.tab.lastAddress).toBe("http://localhost:8080/");
    addressKey("escape");
    render(view);
    expect(renderedIds.has("browser-server-menu")).toBe(false);
    const focusesBefore = focusCount;
    addressKey("escape");
    expect(focusCount).toBe(focusesBefore + 1);
    view.addressInput.set_value("300");
    withCallContext(cx => view.addressInput.listeners.get("change")({}, cx));
    render(view);
    expect([...renderedIds].filter(id => id.startsWith("browser-server-menu-"))).toEqual(["browser-server-menu-list", "browser-server-menu-3000"]);
    withCallContext(cx => overlayPointerHandlers.get("browser-server-menu-3000:on_mouse_down:left")!({ modifiers: {} }, cx));
    expect(view.tab.lastAddress).toBe("http://localhost:3000/");
    expect(view.tabs).toHaveLength(3);
  } finally {
    mockPlatform = "windows";
  }
});

test("a space on another machine lists its servers and loads localhost through a shared forward, or explains the tunnel without one", async () => {
  const flush = () => new Promise(resolve => setTimeout(resolve, 0));
  const opened: string[] = [];
  activeSpace = "devbox/s1";
  spaceList = [{ active: true, id: "devbox/s1", name: "api", machine: "devbox", tabs: [] }];
  hostPanel.children = [{ id: "panel-body", active: "browser" }];
  hcReply = args => args[1] === "ls" ? { code: 0, stdout: '{"forwards":[]}', stderr: "" }
    : args[1] === "open" ? (opened.push(args[5]), { code: 0, stdout: JSON.stringify({ id: "f" + opened.length, local: "127.0.0.1:53211" }), stderr: "" })
    : undefined;
  execReply = cmd => cmd === "ss" ? { code: 0, stdout: 'LISTEN 0 511 *:5173 *:* users:(("node",pid=4242,fd=23))\n', stderr: "" } : undefined;
  const view = open();
  timers.shift()!();
  render(view);
  timers.shift()!();
  await tasks.at(-1);
  expect(execCalls[0]).toEqual({ cmd: "ss", args: ["-ltnp"], on: "devbox" });
  expect(render(view).has("Choose a server running on devbox, or enter an address above.")).toBe(true);
  expect(renderedLabels.get("browser-server-start-5173")).toBe("Open localhost:5173, node");

  state = { ...state, url: "http://localhost:53211/app?x=1", title: "" };
  withCallContext(cx => view.go(cx, "localhost:5173/app?x=1"));
  await tasks.at(-1);
  await tasks.at(-1);
  expect(hcCalls).toEqual([["forward", "ls", "--json"], ["forward", "open", "--on", "devbox", "--port", "5173", "--json"]]);
  expect(calls.at(-1)).toEqual({ method: "navigate", params: { url: "http://localhost:53211/app?x=1",
    forwards: [{ machine: "devbox", port: 53211, remote: "localhost:5173" }] } });
  expect(view.tab.lastAddress).toBe("http://localhost:5173/app?x=1");
  expect(view.addressInput.value()).toBe("http://localhost:5173/app?x=1");
  render(view);
  expect(renderedLabels.get("browser-machine")).toBe("Runs on devbox");
  expect(renderedLabels.get("browser-tab-preview")).toBe("devbox · localhost:5173/app?x=1");
  // Kept for the server on devbox, not for the port it has here; the engine gets that port.
  withCallContext(cx => view.changeZoom(1, cx));
  withCallContext(cx => view.changeScheme(view.hostKey(view.tab), "dark", cx));
  await Promise.all(tasks.slice(-2));
  expect([storage.get("browser.zoom"), storage.get("browser.appearance")]).toEqual(['{"devbox/localhost:5173":1.1}', '{"devbox/localhost:5173":"dark"}']);
  expect(calls.slice(-2)).toEqual([{ method: "zoom", params: { factor: 1.1 } }, { method: "appearance", params: { schemes: { "localhost:53211": "dark" } } }]);
  render(view);
  expect(renderedLabels.get("browser-appearance-badge")).toBe("Page appearance Dark, follow the system");
  withCallContext(cx => view.changeScheme(view.hostKey(view.tab), "system", cx));
  view.receive({ event: "state", data: { ...state, error: "Could not connect to the server." } }, cx);
  expect(render(view).has("Check that the server is running on devbox, then try again.")).toBe(true);

  const first = view.tab, second = withCallContext(cx => view.addTab(cx));
  withCallContext(cx => view.go(cx, "http://localhost:5173/"));
  await tasks.at(-1);
  await tasks.at(-1);
  expect(opened).toEqual(["5173"]);
  withCallContext(cx => view.closeTab(first, cx));
  withCallContext(cx => view.closeTab(second, cx));
  await flush();
  expect(hcCalls.filter(args => args[1] === "close")).toEqual([["forward", "close", "f1", "--json"]]);

  hcCalls = [];
  hcReply = args => args[0] === "machine" ? { code: 0, stdout: JSON.stringify({ machines: [{ name: "devbox", target: "me@devbox.example", via: false }] }), stderr: "" }
    : { code: 2, stdout: "", stderr: "unrecognized subcommand 'forward'" };
  state = { ...state, url: "http://localhost:3000/" };
  const plain = open();
  withCallContext(cx => plain.go(cx, "localhost:3000/"));
  await tasks.at(-1);
  await tasks.at(-1);
  await flush();
  expect(calls.at(-1)).toEqual({ method: "navigate", params: { url: "http://localhost:3000/" } });
  plain.receive({ event: "state", data: { ...state, url: "http://localhost:3000/", error: "Could not connect to the server." } }, cx);
  render(plain);
  expect(renderedText.has("This page runs on devbox")).toBe(true);
  expect(renderedText.has("ssh -L 3000:localhost:3000 me@devbox.example")).toBe(true);
  expect(renderedIds.has("browser-machine")).toBe(false);

  hcReply = args => args[1] === "ls" ? { code: 0, stdout: '{"forwards":[]}', stderr: "" }
    : { code: 0, stdout: JSON.stringify({ id: "f9", local: "127.0.0.1:3000" }), stderr: "" };
  click(plain, "browser-retry");
  await tasks.at(-1);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "navigate", params: { url: "http://localhost:3000/",
    forwards: [{ machine: "devbox", port: 3000, remote: "localhost:3000" }] } });
  plain.close();
  await flush();
  expect(hcCalls.at(-1)).toEqual(["forward", "close", "f9", "--json"]);
});

test("a blank panel does not start Chromium; navigation buttons use the retained session", async () => {
  const view = open();
  timers.shift()!(); // mount the otherwise idle event listener
  tasks.length = 0; // the event and command listeners are intentionally still waiting
  expect(calls).toEqual([]);
  view.addressInput.set_value("localhost:5173");
  submitAddress(view);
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
  await tasks.at(-1);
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
  expect(sends[0][2]).toContain(crop().path);
  sendCode = 0;
  click(view, "browser-send");
  await tasks.at(-1);
  expect(view.pins()).toEqual([]);
});

test("compact Design Mode resolves a named local recipient without interposing a picker", async () => {
  entries[0].tab_name = "Studio";
  entries[0].program.name = "Node";
  entries[1].tab_name = "Review";
  entries[1].program.name = "Node";
  entries.push({ address: "remote/t3", space: "project", tab_name: "Remote", program: { name: "Remote" } });
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  expect([...render(view)].join("")).toContain("Click or drag to select · Hold Ctrl to use page · ↑↓ to adjust");
  expect(renderedIds.has("browser-recipient")).toBe(false);
  draftNote(view, "Use a stronger border.");
  render(view);
  expect(renderedLabels.get("browser-send-note")).toBe("Send note to Review");
  expect(renderedText.has("To Node")).toBe(false);
  openMenu(view, "settings");
  click(view, "browser-recipient");
  expect(clickHandlers.has("browser-recipient-remote/t3")).toBe(false);
  click(view, "browser-recipient-t1");
  openMenuClose(view);
  render(view);
  expect(renderedLabels.get("browser-send-note")).toBe("Send note to Studio");
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("Use a stronger border.");
  expect(sends).toEqual([]);
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[0].slice(0, 2)).toEqual(["send", "t1"]);
  expect(sends[0][2]).toContain("Use a stronger border.");
  expect(view.draft).toBeNull();
});

test("direct send failure keeps the draft and permits an explicit retry", async () => {
  const view = open();
  liveDraft(view);
  sendCode = 1;
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect([...render(view)].join(" ")).toContain("agent is gone");
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("Use less padding.");
  expect(view.pins()).toEqual([]);
  expect(view.draft.pin.selector).toBe("#action");
  sendCode = 0;
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends).toHaveLength(2);
  expect(sends[1]).toEqual(sends[0]);
  expect(groupRequests).toHaveLength(1);
  expect(view.draft).toBeNull();
});

test("two tabs retain recipients, drafts and queues without cross-tab delivery", async () => {
  const view = open();
  const a = view.tab;
  pick(view);
  choose(view, "t1");
  openMenu(view, "queue");
  expect(render(view).has("Send queued note to t1")).toBe(false);
  expect(renderedText.has("Assign 1 queued note to t1")).toBe(true);
  openMenu(view, "queue");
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
  view.selectTab(b, cx);
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("Only tab B.");
  render(view);
  expect(renderedLabels.get("browser-send-note")).toBe("Send note to t2");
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
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("");
  view.noteInput.writeText("First line.");
  noteKey(view, "shift-enter");
  expect(sends).toEqual([]);
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("First line.\n");
  view.noteInput.replace("Second line.");
  openMenu(view, "settings");
  click(view, "browser-recipient");
  noteKey(view, "enter");
  expect(sends).toEqual([]);
  view.key({ key: "escape", modifiers: {} }, cx);
  openMenuClose(view);
  expect(view.draft).not.toBeNull();
  sendCode = 1;
  noteKey(view, "enter");
  await tasks.at(-1);
  expect(sends[0][1]).toBe("t2");
  expect(sends[0][2]).toContain("First line.\nSecond line.");
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("First line.\nSecond line.");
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
  sendOpensQueue(view);
  openMenu(view, "queue");
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies[0]).toContain("C:/scratch/old.png");
  openMenu(view, "queue");
  click(view, "browser-assign-notes");
  expect(sends).toEqual([]);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Saved before tabs.");
  expect(view.pins()).toEqual([]);
});

test("a blank tab never displays another tab's Send count; closing that tab moves its notes into this one", async () => {
  const view = open(), source = view.tab;
  view.receive({ event: "state", data: state }, cx);
  pick(view); await tasks.at(-1);
  pick(view); await tasks.at(-1);
  render(view);
  expect(renderedIds.has("browser-send-count")).toBe(true);
  const blank = view.addTab(cx);
  render(view);
  expect(renderedIds.has("browser-send-split")).toBe(false);
  view.selectTab(source, cx);
  render(view);
  expect(renderedIds.has("browser-send-count")).toBe(true);
  view.selectTab(blank, cx);
  view.closeTab(source, cx);
  // They move to the tab that takes its place, numbers kept, and wait there to be assigned.
  render(view);
  expect(renderedIds.has("browser-send-count")).toBe(true);
  expect(view.storedPins(activeSpace)).toHaveLength(2);
  expect(view.pins().map((pin: any) => pin.number)).toEqual([1, 2]);
  openMenu(view, "browser");
  expect(render(view).has("Saved notes")).toBe(false);
  openMenuClose(view);
  expect(sends).toEqual([]);
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  expect(view.paintedPins(blank, activeSpace).map((pin: any) => pin.number)).toEqual([1, 2]);
});

test("a closed tab's failed in-flight queue cannot be assigned until its send settles", async () => {
  const view = open(), a = view.tab;
  pick(view);
  let finish!: () => void;
  sendWait = new Promise((resolve) => { finish = resolve; });
  sendCode = 1;
  click(view, "browser-send");
  const delivery = tasks.at(-1);
  view.addTab(cx);
  view.chooseRecipient(cx, view.tab, activeSpace, "t1");
  view.closeTab(a, cx);
  expect(view.pins()).toHaveLength(0);
  finish();
  await delivery;
  expect(view.pins()).toHaveLength(1);
  render(view);
  sendOpensQueue(view);
  openMenu(view, "queue");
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

test("a restarted preview can recover saved evidence without claiming its old tab's delivery", async () => {
  const first = open();
  first.receive({ event: "state", data: state }, cx);
  pick(first);
  await tasks.at(-1);
  sessionStorage.setItem("browser.tabs:" + first.owner, "null");
  const view = open();
  expect(view.tab.id).toBe(first.tab.id);
  expect(view.recipient().address).toBe("t2");
  expect(view.pins()).toHaveLength(1);
  // The note moved to the reopened tab. Terminal addresses can change across a restart, so it
  // waits to be assigned: Send opens the queue that assigns it, and sends nothing.
  render(view);
  expect(renderedIds.has("browser-send-count")).toBe(true);
  sendOpensQueue(view);
  expect(render(view).has("Assign 1 queued note to t2")).toBe(true);
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies[0]).toContain(crop().path);
  expect(sends).toEqual([]);
});

test("recipient and queue rows have non-shrinking height inside a bounded viewport", () => {
  const view = open();
  view.page.inspecting = true;
  openMenu(view, "settings");
  click(view, "browser-recipient");
  render(view);
  expect(renderedSizing.get("browser-recipient-list")).toMatchObject({ h: 76, flex_none: true, overflow_y_scrollbar: true });
  expect(renderedSizing.get("browser-recipient-t1")).toMatchObject({ h: 32, flex_none: true });
  for (let i = 0; i < 6; ++i) entries.push({ address: `other${i}`, space: activeSpace, tab_name: `Other ${i}`, program: { name: "Other" } });
  render(view);
  expect(renderedSizing.get("browser-recipient-list")?.h).toBe(144);
  click(view, "browser-recipient-t1");
  draftNote(view);
  queueDraft(view);
  render(view);
  openMenu(view, "queue");
  render(view);
  expect(renderedSizing.get("browser-pin-list")).toMatchObject({ h: 35, flex_none: true });
  expect(renderedSizing.get(view.pins()[0].id)).toMatchObject({ h: 34, flex_none: true });
  view.tab.diagnostic = "console";
  view.tab.logs = [{ text: "A fixture log", level: "info" }];
  render(view);
  expect(renderedSizing.get("browser-diagnostics-list")).toMatchObject({ h: 22, flex_none: true });
  expect(renderedSizing.get("browser-log-0")).toMatchObject({ h: 22, flex_none: true });
});

test("the editor beside an element keeps the recipient and direct send together", async () => {
  const view = open();
  view.page.inspecting = true;
  view.previewSize = { width: 720, height: 450 };
  view.receive({ event: "selection", data: { kind: "pick", viewport: view.previewSize,
    element: { selector: "#action", tag: "button", rect: { x: 70, y: 110, width: 120, height: 32 } },
  } }, cx);
  view.noteInput.writeText("Make the label bolder.");
  render(view);
  expect(renderedLabels.get("browser-send-note")).toBe("Send note to t2");
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
  expect(renderedSizing.get("browser-anchored-editor")?.h).toBeUndefined();
  expect(renderedIds.has("browser-recipient")).toBe(false);
  expect(renderedIds.has("browser-note-add")).toBe(false);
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
  view.noteInput.writeText("Keep the note while moving.");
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
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("Keep the note while moving.");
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

function dropFiles(view: any, paths: string[]) {
  render(view);
  const drop = dropHandlers.get("browser-note-drop-target");
  expect(drop).toBeDefined();
  let consumed = false;
  withCallContext(cx => drop!({ paths }, cx), { ...cx, stop_propagation() { consumed = true; } });
  expect(consumed).toBe(true);
}

test("dropping references preserves the comment, disambiguates filenames and removes just the chosen path", async () => {
  const view = open();
  liveDraft(view, "Compare these.");
  const before = view.noteInput.content();
  const a = "/Users/Me/Light/Logo 2.png", b = "C:\\Design\\Dark\\Logo 2.png";
  dropFiles(view, [a, a, b]);
  dropFiles(view, [b, "https://example.com/not-a-file", "relative", ""]);
  expect(view.noteInput.content()).toEqual(before);
  expect(view.draft.filePaths).toEqual([a, b]);
  expect([...render(view)]).toEqual(expect.arrayContaining(["Logo 2.png", "Light", "Dark"]));
  expect(renderedText.has("2 paths")).toBe(false);
  expect(renderedSizing.get("browser-note-files")).toMatchObject({ h: 74, border_1: true });
  expect(renderedSizing.get("browser-note-footer")?.h).toBe(56);
  expect(renderedSizing.get("browser-send-note")?.h).toBe(32);
  expect(renderedLabels.get("browser-note-remove-file-0")).toContain(a);
  click(view, "browser-note-remove-file-0");
  expect(view.draft.filePaths).toEqual([b]);
  expect(render(view).has("Dark")).toBe(false);
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[0][2]).toContain(b);
  expect(sends[0][2]).not.toContain(a);
  expect(JSON.stringify(annotations)).not.toContain("Logo 2.png");
  expect(screenshotPaths(submitted[0])).not.toContain(b);
});

test("reference edits during capture and send stay in the open draft", async () => {
  const view = open();
  liveDraft(view);
  const a = "/tmp/before.png", b = "/tmp/after.png";
  dropFiles(view, [a]);
  queueDraft(view);
  dropFiles(view, [b]);
  await Promise.all(tasks);
  expect(view.pins()[0].filePaths).toEqual([a]);
  expect(view.draft.filePaths).toEqual([a, b]);
  click(view, "browser-send-note");
  click(view, "browser-note-remove-file-0");
  await Promise.all(tasks);
  expect(sends[0][2]).toContain(a);
  expect(sends[0][2]).toContain(b);
  expect(view.draft.filePaths).toEqual([b]);
});

test("a cancelled edit leaves the saved references intact and batch copy and send use the saved paths", async () => {
  const view = open();
  liveDraft(view);
  const path = "/tmp/colours.css";
  dropFiles(view, [path]);
  queueDraft(view);
  await Promise.all(tasks);
  const id = view.pins()[0].id;
  view.editPin(id, cx);
  click(view, "browser-note-remove-file-0");
  noteKey(view, "escape");
  view.editPin(id, cx);
  expect(view.draft.filePaths).toEqual([path]);
  noteKey(view, "escape");
  pick(view);
  await Promise.all(tasks);
  openMenu(view, "queue");
  expect(render(view).has("1 path")).toBe(true);
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies[0].split(path)).toHaveLength(2);
  click(view, "browser-send");
  await Promise.all(tasks);
  expect(sends[0][2]).toEqual(copies[0]);
});

test("file rows scroll in a short preview, oversized drops are atomic, stale drops ignore a replacement draft", () => {
  const view = open();
  view.previewSize = { width: 320, height: 210 };
  draftNote(view);
  const paths = Array.from({ length: 12 }, (_, i) => `/tmp/${i}.png`);
  dropFiles(view, paths);
  dropFiles(view, ["/tmp/extra.txt"]);
  expect(view.draft.filePaths).toEqual(paths);
  expect([...render(view)].join(" ")).toContain("up to 12 paths");
  expect(renderedText.has("12 paths")).toBe(true);
  expect(renderedSizing.get("browser-note-files")).toMatchObject({ h: 38, border_1: true, overflow_y_scrollbar: true });
  const stale = [...dropHandlers.values()][0];
  noteKey(view, "escape");
  draftNote(view);
  stale({ paths }, cx);
  expect(view.draft.filePaths).toEqual([]);
});

test("text entered while the previous version is sending stays in a draft", async () => {
  const view = open();
  draftNote(view);
  click(view, "browser-send-note");
  view.noteInput.writeText("This edit has not been sent.");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Use less padding.");
  expect(sends[0][2]).not.toContain("This edit has not been sent.");
  expect(view.draft).not.toBeNull();
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("This edit has not been sent.");
  expect([...render(view)].join(" ")).toContain("Your newer edit is still a draft.");
});

test("an unavailable recipient leaves queueing usable without submitting", () => {
  const view = open();
  entries = [{ address: "remote/t1", space: "project", program: { name: "Remote" }, tab_name: "Remote" }];
  draftNote(view);
  expect([...render(view)].join(" ")).toContain("No local recipient");
  expect(clickHandlers.has("browser-send-note")).toBe(false);
  queueDraft(view);
  expect(view.pins()).toHaveLength(1);
  expect(sends).toEqual([]);
  entries.push({ address: "t3", space: "project", tab_name: "Builder", program: { name: "Builder" } });
  openMenu(view, "queue");
  expect([...render(view)].join(" ")).toContain("Builder");
  sendOpensQueue(view);
  click(view, "browser-assign-notes");
  expect(sends).toEqual([]);
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(true);
});

test("a dismissed recipient or a stale send control cannot submit to a different agent or space", () => {
  const view = open();
  draftNote(view);
  choose(view, "t2");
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
  expect([...render(view)].join(" ")).toContain("Note not sent to t2");
  expect(clickHandlers.has("browser-send-note")).toBe(false);
  choose(view, "t1");
  render(view);
  expect(renderedLabels.get("browser-send-note")).toBe("Send note to t1");
  expect(view.noteInput.value().replaceAll("\uFFFC", "")).toBe("Use less padding.");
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
  queueDraft(view);
  expect(render(view).has("2")).toBe(true);
  expect(renderedLabels.get("browser-send")).toBe("Send queued notes to t2");
  expect(sends).toEqual([]);
  click(view, "browser-send");
  await tasks.at(-1);
  expect(sends).toHaveLength(1);
  expect(sends[0][2]).toContain("First change.");
  expect(sends[0][2]).toContain("Second change.");
  expect(view.pins()).toEqual([]);
  expect(render(view).has("2 notes sent to t2.")).toBe(true);
});

test("a reopened queue stays with its owner and a stale send cannot cross contexts", async () => {
  const first = open();
  pick(first);
  const view = open();
  expect(render(view).has("1")).toBe(true);
  expect(renderedLabels.get("browser-send")).toBe("Send queued notes to t2");
  const send = clickHandlers.get("browser-send")!;
  focusedAddress = "t1";
  withCallContext((cx) => send({}, cx));
  expect(sends).toEqual([]);
  focusedAddress = "t2";
  click(view, "browser-send");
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

test("a chosen agent that disappears is not silently replaced, and notes stay in their space", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  await tasks.at(-1);
  choose(view, "t1");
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
  choose(view, "t2");
  expect(view.recipient()?.address).toBe("t2");
});

test("a native drag makes a queued region screenshot without sending", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  state.inspecting = true;
  click(view, "browser-design-mode");
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "inspect", params: { enabled: true } });
  openMenu(view, "settings");
  click(view, "browser-region");
  expect(regionMode).toEqual([true]);
  const rect = { x: 12, y: 21, width: 220, height: 94 };
  view.receive({ event: "region", data: { rect } }, cx);
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ method: "screenshot", params: { rect } });
  view.noteInput.writeText("Crop this region.");
  queueDraft(view);
  expect(view.pins()[0]).toMatchObject({kind: "region", rect, screenshot: "C:/scratch/region.png", note: "Crop this region."});
  expect(sends).toEqual([]);
});

test("a failed region capture leaves a note with bounds and no image", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  bridgeError = new Error("No screenshot available");
  const rect = { x: 12, y: 21, width: 220, height: 94 };
  view.receive({ event: "region", data: { rect, implicit: true } }, cx);
  await tasks.at(-1);
  view.noteInput.writeText("Line up this section.");
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(groupRequests).toEqual([]);
  expect(submitted[0][0]).toMatchObject({ kind: "region", rect, note: "Line up this section." });
  expect(screenshotPaths(submitted[0])).toEqual([]);
});

test("an edited queued region can be sent directly without consuming another queued note", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  openMenu(view, "settings");
  click(view, "browser-region");
  const rect = { x: 12, y: 21, width: 220, height: 94 };
  view.receive({ event: "region", data: { rect } }, cx);
  await tasks.at(-1);
  view.noteInput.writeText("Unedited crop.");
  dropFiles(view, ["/tmp/palette.jpg"]);
  queueDraft(view);
  pick(view);
  await tasks.at(-1);
  openMenu(view, "queue");
  click(view, "browser-edit-" + view.pins()[0].id);
  view.noteInput.writeText("Crop just the label.");
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends[0][2]).toContain("Crop just the label.");
  expect(sends[0][2]).toContain("/tmp/palette.jpg");
  expect(sends[0][2]).toContain("C:/scratch/region.png");
  expect(sends[0][2]).not.toContain("Unedited crop.");
  expect(view.pins()).toEqual([expect.objectContaining({ kind: "element", note: "Use less padding." })]);
});

test("edit, copy an individual draft without submitting, then send just that note", async () => {
  const view = open();
  view.receive({ event: "state", data: state }, cx);
  pick(view);
  await tasks.at(-1);
  pick(view);
  await tasks.at(-1);
  const id = view.pins()[0].id;
  openMenu(view, "queue");
  click(view, "browser-edit-" + id);
  view.noteInput.writeText("Discard this edit.");
  // Esc discards the open comment.
  view.key({ key: "escape", modifiers: {} }, cx);
  expect(view.pins()[0].note).toBe("Use less padding.");
  openMenu(view, "queue");
  click(view, "browser-edit-" + id);
  view.noteInput.writeText("Change only this one.");
  queueDraft(view);
  openMenu(view, "queue");
  click(view, "browser-select-" + id);
  click(view, "browser-note-all");
  expect(view.batch()).toHaveLength(2);
  openMenu(view, "queue");
  click(view, "browser-select-" + id);
  openMenu(view, "queue");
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
  submitAddress(view);
  await tasks.at(-1);
  openMenu(view, "browser");
  click(view, "browser-console");
  await tasks.at(-1);
  expect(view.diagnostic).toBe("console");
  openMenu(view, "browser");
  click(view, "browser-network");
  await tasks.at(-1);
  expect(view.diagnostic).toBe("network");
  click(view, "browser-refresh-logs");
  await tasks.at(-1);
  click(view, "browser-close-logs");
  expect(view.diagnostic).toBeNull();
  openMenu(view, "browser");
  click(view, "browser-restart");
  await tasks.at(-1);
  expect(calls.map((call) => call.method)).toEqual(["navigate", "console", "network", "network", "restart"]);
});

test("zoom steps like a browser, keeps to 25-500% and forgets 100% and broken saved values", () => {
  expect(stepZoom(1, 1)).toBe(1.1);
  expect(stepZoom(1, -1)).toBe(0.9);
  expect(stepZoom(1.25, 0)).toBe(1);
  expect(stepZoom(0.25, -1)).toBe(0.25);
  expect(stepZoom(5, 1)).toBe(5);
  expect(readZooms("not json")).toEqual({});
  expect(readZooms(JSON.stringify({ "a.test": 1.5, "b.test": 1, "c.test": 9, "d.test": "2" }))).toEqual({ "a.test": 1.5 });
  let zooms = {};
  for (let i = 0; i < 205; i++) zooms = setZoom(zooms, `site${i}.test`, 1.5);
  expect(Object.keys(zooms)).toHaveLength(200);
  expect(zooms).not.toHaveProperty("site0.test");
  expect(setZoom(zooms, "site204.test", 1)).not.toHaveProperty("site204.test");
  expect(readSchemes(JSON.stringify({ "a.test": "dark", "b.test": "system", "c.test": "sepia", "d.test": "light" }))).toEqual({ "a.test": "dark", "d.test": "light" });
  expect(setScheme(setScheme({}, "a.test", "dark"), "a.test", "system")).toEqual({});
});

test("appearance is kept per host and shown beside the address, and agents resize and set it through the same controls", async () => {
  const view = liveBrowser();
  openMenu(view, "browser");
  click(view, "browser-appearance-dark");
  await Promise.all(tasks);
  expect(calls.at(-1)).toEqual({ method: "appearance", params: { schemes: { "localhost:5173": "dark" } } });
  expect(JSON.parse(storage.get("browser.appearance")!)).toEqual({ "localhost:5173": "dark" });
  render(view);
  expect(renderedSizing.get("browser-appearance-dark")?.bg).toBeDefined();
  expect(renderedSizing.get("browser-appearance-system")?.bg).toBeUndefined();
  expect(renderedLabels.get("browser-appearance-badge")).toBe("Page appearance Dark, follow the system");
  calls.length = 0;
  const restarted = open();
  restarted.addressInput.set_value("localhost:4000");
  submitAddress(restarted);
  await Promise.all(tasks);
  // A page on another host gets the map too: a link or a redirect can lead to a dark one.
  expect(calls).toEqual([{ method: "navigate", params: { url: "http://localhost:4000/", schemes: { "localhost:5173": "dark" } } }]);
  click(view, "browser-appearance-badge");
  await Promise.all(tasks);
  expect(storage.get("browser.appearance")).toBe("{}");
  expect(calls.at(-1)).toEqual({ method: "appearance", params: { schemes: {} } });

  const ask = async (id: number, method: string, args: object) => {
    view.receive({ event: "agentAsk", data: { id, method, args } }, cx);
    await Promise.all(tasks);
    return calls.filter(call => call.method === "agentReply").at(-1)?.params;
  };
  const emulation = () => calls.filter(call => call.method === "emulation").at(-1)?.params;
  expect(await ask(7, "resize", { preset: "mobile" })).toEqual({ id: 7 });
  expect(view.tab.devicePreview).toBe(true);
  expect(emulation()).toMatchObject({ enabled: true, preset: "iphone-17", width: 402, height: 874, uaProfile: "iphone-17" });
  expect(await ask(8, "resize", { width: 800, height: 600 })).toEqual({ id: 8 });
  expect(emulation()).toMatchObject({ preset: "responsive", width: 800, height: 600, uaProfile: "android-mobile" });
  expect(view.deviceInputs.width.value()).toBe("800");
  expect((await ask(9, "resize", { preset: "watch" }))?.error).toContain("Unknown size");
  for (const [width, height] of [[0, 0], [-1, 500], [99999, 100]]) {
    expect((await ask(13, "resize", { width, height }))?.error).toBe(`${width} × ${height} is out of range. Width and height can each be 50 to 4096 CSS pixels.`);
  }
  for (const args of [{ preset: 390 }, { height: 844 }]) expect((await ask(14, "resize", args))?.error).toStartWith("Give a width and a height");
  expect((await ask(15, "resize", { width: "wide", height: 844 }))?.error).toContain("in CSS pixels");
  expect(emulation()).toMatchObject({ width: 800, height: 600 });
  expect(await ask(16, "resize", { preset: "Tablet" })).toEqual({ id: 16 });
  expect(emulation()).toMatchObject({ preset: "ipad-air-11" });
  expect(await ask(10, "resize", { preset: "RESET" })).toEqual({ id: 10 });
  expect(view.tab.devicePreview).toBe(false);
  expect(emulation()).toEqual({ enabled: false });
  expect(await ask(11, "appearance", { scheme: "LIGHT" })).toEqual({ id: 11 });
  expect((await ask(12, "appearance", { scheme: "sepia" }))?.error).toBe("Use light, dark or system.");
  expect(JSON.parse(storage.get("browser.appearance")!)).toEqual({ "localhost:5173": "light" });
  render(view);
  expect(renderedLabels.get("browser-appearance-badge")).toBe("Page appearance Light, follow the system");
});

test("a tab strip that overflows keeps the selected tab in view and scrolls with the wheel", () => {
  const view = open();
  withCallContext(cx => { for (let i = 0; i < 5; i++) view.addTab(cx, false); });
  render(view);
  expect(view.stripX).toBe(0);
  // Six 160 px tabs, 2 px apart, in 400 px. A restored selection shows as soon as the strip is measured.
  withCallContext(cx => view.selectTab(view.tabs[3], cx));
  sizeHandlers.get("browser-tab-scroll")!({ width: 400, height: 28 }, cx);
  render(view);
  expect(view.stripX).toBe(246);
  const wheel = (x: number, y = 0) => { overlayPointerHandlers.get("browser-tab-scroll:wheel")!({ delta: { x, y } }, cx); render(view); };
  wheel(-1000);
  expect(view.stripX).toBe(570);
  wheel(0, 100);
  expect(view.stripX).toBe(470);
  wheel(1000);
  expect(view.stripX).toBe(0);
  withCallContext(cx => view.selectTab(view.tabs[5], cx));
  render(view);
  expect(view.stripX).toBe(570);
});

test("page zoom is kept per host across restarts, sits out Device preview, and hard reload skips the cache", async () => {
  const view = open();
  view.addressInput.set_value("localhost:5173");
  submitAddress(view);
  await tasks.at(-1);
  view.receive({ event: "shortcut", data: { key: "zoom-in" } }, cx);
  openMenu(view, "browser");
  click(view, "browser-zoom-in");
  await Promise.all(tasks);
  render(view);
  expect(renderedText.has("125%")).toBe(true);
  expect(JSON.parse(storage.get("browser.zoom")!)).toEqual({ "localhost:5173": 1.25 });
  view.toggleDevice(cx);
  view.toggleDevice(cx);
  click(view, "browser-zoom-badge");
  await Promise.all(tasks);
  expect(storage.get("browser.zoom")).toBe("{}");
  view.receive({ event: "shortcut", data: { key: "zoom-out" } }, cx);
  openMenu(view, "browser");
  click(view, "browser-hard-reload");
  view.receive({ event: "shortcut", data: { key: "hard-reload" } }, cx);
  await Promise.all(tasks);
  expect(calls.filter(call => call.method !== "navigate" && call.method !== "emulation")).toEqual([
    { method: "zoom", params: { factor: 1.1 } }, { method: "zoom", params: { factor: 1.25 } },
    { method: "zoom", params: { factor: 1 } }, { method: "zoom", params: { factor: 1.25 } },
    { method: "zoom", params: { factor: 1 } }, { method: "zoom", params: { factor: 0.9 } },
    { method: "reload", params: { ignoreCache: true } }, { method: "reload", params: { ignoreCache: true } },
    { method: "zoom", params: { factor: 0.9 } },
  ]);
  calls.length = 0;
  const restarted = open();
  restarted.addressInput.set_value("localhost:5173");
  submitAddress(restarted);
  await Promise.all(tasks);
  expect(calls.filter(call => call.method === "zoom")).toEqual([{ method: "zoom", params: { factor: 0.9 } }]);
});

test("find on page searches as you type, steps with Enter and Shift+Enter, clears on Escape, and stays out of Design Mode", async () => {
  findReply = params => params.clear ? null : { matches: 3, active: params.step < 0 ? 3 : params.step > 0 ? 2 : 1 };
  const view = open();
  view.addressInput.set_value("localhost:5173");
  submitAddress(view);
  await tasks.at(-1);
  view.receive({ event: "shortcut", data: { key: "find" } }, cx);
  render(view);
  expect(renderedIds.has("browser-find")).toBe(true);
  const typed = timers.length;
  view.findInput.set_value("save");
  view.findInput.listeners.get("change")({}, cx);
  timers.slice(typed).forEach(run => run());
  await tasks.at(-1);
  expect(render(view).has("1 of 3")).toBe(true);
  view.findInput.listeners.get("submit")({ shift: false }, cx);
  await tasks.at(-1);
  expect(render(view).has("2 of 3")).toBe(true);
  view.findInput.listeners.get("submit")({ shift: true }, cx);
  await tasks.at(-1);
  view.key({ key: "escape", modifiers: {} }, cx);
  render(view);
  expect(renderedIds.has("browser-find")).toBe(false);
  expect(calls.filter(call => call.method === "find").map(call => call.params)).toEqual([
    { query: "save", step: 0 }, { query: "save", step: 1 }, { query: "save", step: -1 }, { clear: true },
  ]);
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.receive({ event: "shortcut", data: { key: "find" } }, cx);
  render(view);
  expect(renderedIds.has("browser-find")).toBe(false);
  view.receive({ event: "state", data: state }, cx);
  openMenu(view, "browser");
  render(view);
  expect(renderedIds.has("browser-find-open")).toBe(true);
  openMenuClose(view);
  bridgeError = new Error("find isn't available with the legacy browser helper");
  view.openFind(cx);
  view.runFind(1, cx);
  await tasks.at(-1);
  openMenu(view, "browser");
  render(view);
  expect(["browser-find", "browser-find-open"].some(id => renderedIds.has(id))).toBe(false);
  expect(renderedIds.has("browser-hard-reload")).toBe(true);
});

test("typing in an annotation draft skips redundant annotation syncs until chips change", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  const element = { selector: "#cta", tag: "button", text: "Save", rect: { x: 40, y: 80, width: 120, height: 36 } };
  view.receive({ event: "selection", data: { kind: "pick", id: "sel-a", url: state.url, viewport: { width: 600, height: 500 }, element } }, cx);
  render(view);
  const afterPick = annotations.length;
  for (const ch of "Make this wider") {
    view.noteInput.replace(ch);
  }
  expect(annotations.length).toBe(afterPick);
  // Deleting the element chip updates annotations and clears the anchor.
  view.noteInput.set_selected_range({ start: 0, end: 1 });
  view.noteInput.replace("");
  expect(annotations.length).toBe(afterPick + 1);
  expect(annotations.at(-1)?.selected).toEqual([]);
  expect(view.designAnchor).toBeNull();
});

test("offscreen anchor updates avoid redundant re-renders while still restoring when back in view", async () => {
  const view = open();
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.previewSize = { width: 600, height: 500 };
  const element = { selector: "#cta", tag: "button", text: "Save", rect: { x: 40, y: 80, width: 120, height: 36 } };
  view.receive({ event: "selection", data: { kind: "pick", id: "sel-b", url: state.url, viewport: { width: 600, height: 500 }, element } }, cx);
  render(view);
  let notifies = 0;
  const spyCx = { ...cx, notify: () => { notifies++; } };
  // Scroll offscreen once -> triggers 1 notify (switches from anchored to docked).
  view.receive({ event: "selection", data: { kind: "anchor", id: "sel-b", viewport: { width: 600, height: 500 }, element: { ...element, rect: { ...element.rect, y: -120 } } } }, spyCx);
  expect(notifies).toBe(1);
  // Further offscreen updates produce the same null anchor -> no redundant notify.
  view.receive({ event: "selection", data: { kind: "anchor", id: "sel-b", viewport: { width: 600, height: 500 }, element: { ...element, rect: { ...element.rect, y: -240 } } } }, spyCx);
  view.receive({ event: "selection", data: { kind: "anchor", id: "sel-b", viewport: { width: 600, height: 500 }, element: { ...element, rect: { ...element.rect, y: -360 } } } }, spyCx);
  expect(notifies).toBe(1);
  // Moving back onscreen triggers notify and re-anchors the editor.
  view.receive({ event: "selection", data: { kind: "anchor", id: "sel-b", viewport: { width: 600, height: 500 }, element } }, spyCx);
  expect(notifies).toBe(2);
  render(view);
  expect(renderedIds.has("browser-anchored-editor")).toBe(true);
});

test("clicking another pin while one is open keeps the open one's edit and opens the other", async () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  draftNote(view, "First queued comment.");
  click(view, "browser-batch-edits");
  noteKey(view, "enter");
  await tasks.at(-1);
  pickTitle(view);
  view.noteInput.writeText("Second queued comment.");
  noteKey(view, "enter");
  await tasks.at(-1);
  const [first, second] = view.pins();
  const text = () => view.noteInput.value().replaceAll("￼", "");

  view.receive({ event: "annotation-open", data: { id: first.id } }, cx);
  expect(text()).toBe("First queued comment.");
  view.noteInput.writeText("First, revised.");
  view.receive({ event: "annotation-open", data: { id: second.id } }, cx);
  await tasks.at(-1);
  expect(view.draft?.pin.id).toBe(second.id);
  expect(text()).toBe("Second queued comment.");
  expect(view.pins().find((pin: any) => pin.id === first.id)).toMatchObject({ note: "First, revised." });
  expect(annotations.at(-1)?.selected).toEqual([expect.objectContaining({ selector: "#title" })]);

  // Back to the first, unchanged: the second stays as it was.
  view.receive({ event: "annotation-open", data: { id: first.id } }, cx);
  await tasks.at(-1);
  expect(view.draft?.pin.id).toBe(first.id);
  expect(text()).toBe("First, revised.");
  expect(view.pins().find((pin: any) => pin.id === second.id)).toMatchObject({ note: "Second queued comment." });
  expect(annotations.at(-1)?.selected).toEqual([expect.objectContaining({ selector: "#action" })]);
  expect(sends).toEqual([]);
});

test("a plain click on another element after typing saves the comment as a pin and starts a new one", async () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  const text = () => view.noteInput.value().replaceAll("￼", "");
  draftNote(view, "First comment.");
  pickTitle(view);
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ selector: "#action", note: "First comment.", number: 1 })]);
  expect(view.draft?.editing).toBe(false);
  expect(view.draft?.elements.map((item: any) => item.selector)).toEqual(["#title"]);
  expect(text()).toBe("");
  expect(annotations.at(-1)?.selected).toEqual([expect.objectContaining({ selector: "#title" })]);
  expect(annotations.at(-1)?.pins).toEqual([expect.objectContaining({ number: 1 })]);

  // The new comment is its own: clearing it leaves the first as it was.
  view.noteInput.writeText("Second comment.");
  view.noteInput.writeText("");
  expect(view.pins()).toEqual([expect.objectContaining({ note: "First comment." })]);

  // A plain click on the element already in the comment changes nothing; Shift-click still adds.
  view.noteInput.writeText("Second comment.");
  pickTitle(view);
  expect(view.draft?.elements.map((item: any) => item.selector)).toEqual(["#title"]);
  view.receive({ event: "selection", data: { kind: "pick", id: "live-action", modifiers: { shift: true }, element: { selector: "#action", tag: "button", text: "Primary action", rect: { x: 12, y: 20, width: 95, height: 28 } } } }, cx);
  expect(view.draft?.elements.map((item: any) => item.selector)).toEqual(["#title", "#action"]);
  // The page highlights only what was clicked; a plain click on an element in the comment puts
  // the whole comment back.
  const sent = annotations.length;
  pickTitle(view);
  await tasks.at(-1);
  expect(annotations.length).toBe(sent + 1);
  expect(annotations.at(-1)?.selected.map((item: any) => item.selector)).toEqual(["#title", "#action"]);
  expect(view.pins()).toHaveLength(1);
  expect(sends).toEqual([]);
});

test("switching agents during next-comment capture saves the old note without opening its successor", async () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  draftNote(view, "Keep this with the original agent.");
  const original = view.tab;
  let finish!: (image: GroupImage) => void;
  groupCapture = () => new Promise(resolve => { finish = resolve; });
  pickTitle(view);
  const filing = tasks.at(-1);
  // Focus can change before the deferred Browser context switch has rendered.
  focusedAddress = "t1";
  finish(crop("previous-owner"));
  await filing;
  expect(view.draft).toBeNull();
  expect(view.storedPins(activeSpace)).toEqual([expect.objectContaining({
    note: "Keep this with the original agent.", groupScreenshot: null,
    delivery: expect.objectContaining({ owner: original.owner, tab: original.noteScope }),
  })]);
  expect(sends).toEqual([]);
});

test("an empty comment shows one placeholder: the field's own, or the label after a single chip", async () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  view.receive({ event: "region", data: { implicit: true, rect: { x: 20, y: 30, width: 120, height: 100 } } }, cx);
  await tasks.at(-1);
  expect(view.draft.pin).toMatchObject({ kind: "region" });
  // The Region chip sits outside the field, so the empty field draws its own placeholder.
  expect(view.noteInput.placeholder).toBe("Describe the change");
  expect(render(view).has("Describe the change")).toBe(false);
  view.cancelNote(cx);

  // A chip fills the field, so the placeholder is drawn after it.
  draftNote(view, "");
  expect(render(view).has("Describe the change")).toBe(true);
  // With the chip deleted the field is empty again and draws its own.
  view.noteInput.set_selected_range({ start: 0, end: view.noteInput.value().length });
  view.noteInput.replace("");
  expect(view.noteInput.tokens()).toEqual([]);
  expect(render(view).has("Describe the change")).toBe(false);
});

test("the native textarea grows up to six rows and adjusts its limit to short previews", () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  draftNote(view, "");
  expect(view.noteInput.autoGrow).toEqual([1, 6]);
  render(view);
  const resize = sizeHandlers.get("browser-page-frame")!;
  resize({ width: 600, height: 160 }, cx);
  expect(view.noteInput.autoGrow).toEqual([1, 3]);
  resize({ width: 600, height: 400 }, cx);
  expect(view.noteInput.autoGrow).toEqual([1, 6]);
});

test("a tab's notes show only in that tab; a closed or restarted tab's notes move to the one that takes its place", async () => {
  const view = open();
  view.previewSize = { width: 600, height: 400 };
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  const a = view.tab;
  pick(view);
  await tasks.at(-1);
  expect(view.pins()).toEqual([expect.objectContaining({ note: "Use less padding.", number: 1 })]);

  // The dropdown stays accessible but doesn't expose the other tab's notes.
  const b = view.addTab(cx);
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  expect(view.tab).toBe(b);
  expect(view.pins()).toEqual([]);
  expect(view.paintedPins(b, view.currentSpace())).toEqual([]);
  render(view);
  expect(clickHandlers.has("browser-send")).toBe(false);
  click(view, "browser-annotation-queue");
  expect(render(view).has("No queued notes")).toBe(true);
  expect(renderedIds.has("browser-pin-list")).toBe(false);
  openMenuClose(view);

  // Closing tab A moves its note here, number kept; it waits to be assigned before it can be sent.
  view.closeTab(a, cx);
  expect(view.pins()).toEqual([expect.objectContaining({ note: "Use less padding.", number: 1 })]);
  expect(view.paintedPins(b, view.currentSpace())).toEqual([expect.objectContaining({ number: 1 })]);
  expect(view.pins()[0].delivery).toMatchObject({ tab: b.noteScope, moved: true });
  expect(view.pinMatches(view.pins()[0], b, view.pins()[0].delivery.target ?? { address: "t2" })).toBe(false);

  // A new tab still shows nothing.
  view.addTab(cx);
  expect(view.pins()).toEqual([]);

  // After a restart one tab opens, and the notes of every tab that didn't come back move to it.
  sessionStorage.setItem("browser.tabs:" + view.owner, "null");
  const reopened = open();
  expect(reopened.pins()).toEqual([expect.objectContaining({ note: "Use less padding.", number: 1 })]);
  reopened.addTab(cx);
  expect(reopened.pins()).toEqual([]);
  expect(sends).toEqual([]);
});

test("runtime setup classifies missing native runtimes across all 3 platforms and ignores ordinary page errors", () => {
  expect(describeRuntimeError("net::ERR_CONNECTION_REFUSED", "windows")).toBeNull();
  expect(describeRuntimeError("net::ERR_NAME_NOT_RESOLVED", "linux")).toBeNull();

  const wv2 = describeRuntimeError("Native browser unavailable: Microsoft Edge WebView2 Runtime is not installed.", "windows");
  expect(wv2).toMatchObject({
    kind: "windows-webview2",
    missing: "Microsoft Edge WebView2 Runtime",
    command: "winget install Microsoft.EdgeWebView2Runtime",
    downloadUrl: "https://developer.microsoft.com/en-us/microsoft-edge/webview2/",
  });

  const dcomp = describeRuntimeError("Native browser unavailable: Windows DirectComposition is disabled (GPUI_DISABLE_DIRECT_COMPOSITION is set).", "windows");
  expect(dcomp).toMatchObject({ kind: "windows-dcomp", missing: "GPUI_DISABLE_DIRECT_COMPOSITION is set" });

  const cefLibs = describeRuntimeError(
    "Native browser unavailable: failed to load CEF runtime (dlopen(/opt/kavex/cef/libcef.so) failed: libnss3.so: cannot open shared object file: No such file or directory)",
    "linux",
  );
  expect(cefLibs).toMatchObject({
    kind: "linux-cef-libs",
    missing: "libnss3.so",
    needsRestart: false,
  });
  expect(cefLibs?.command).toContain("libnss3");

  const cefMissing = describeRuntimeError("Native browser unavailable: CEF runtime (libcef.so) is not installed.", "linux");
  expect(cefMissing).toMatchObject({
    kind: "linux-cef-missing",
    missing: "cef/libcef.so",
    command: "bash scripts/provision-browser --cef-only target/release/cef",
  });

  const mac = describeRuntimeError("Native browser unavailable: macOS WebKit view could not attach to this window.", "macos");
  expect(mac).toMatchObject({ kind: "macos-webkit", missing: "macOS WKWebView host" });

  const forced = describeRuntimeError("Browser helper is not installed (KAVEX_BROWSER_BACKEND=helper is set).", "macos");
  expect(forced).toMatchObject({ kind: "helper-forced", command: "just browser-helper" });
});

test("missing native WebView2 renders the guided setup card with copyable command, download link, and retry", async () => {
  const view = open();
  bridgeError = new Error("Native browser unavailable: Microsoft Edge WebView2 Runtime is not installed.");
  view.addressInput.set_value("localhost:5173");
  view.go(cx);
  await tasks.at(-1);

  const text = render(view);
  expect(renderedIds.has("browser-runtime-setup")).toBe(true);
  expect(renderedIds.has("browser-runtime-card")).toBe(true);
  expect(text.has("Edge WebView2 Runtime is missing")).toBe(true);
  expect(text.has("Microsoft Edge WebView2 Runtime")).toBe(true);
  expect(text.has("winget install Microsoft.EdgeWebView2Runtime")).toBe(true);

  click(view, "browser-setup-copy");
  expect(copies).toEqual(["winget install Microsoft.EdgeWebView2Runtime"]);
  expect(render(view).has("Copied")).toBe(true);

  click(view, "browser-setup-download");
  await tasks.at(-1);
  expect(execCalls).toEqual([{
    cmd: "rundll32.exe",
    args: ["url.dll,FileProtocolHandler", "https://developer.microsoft.com/en-us/microsoft-edge/webview2/"],
  }]);

  click(view, "browser-setup-copy-error");
  expect(copies.at(-1)).toBe("Native browser unavailable: Microsoft Edge WebView2 Runtime is not installed.");

  bridgeError = null;
  click(view, "browser-retry");
  await tasks.at(-1);
  expect(view.page).toMatchObject({ error: null, title: "Fixture" });
  render(view);
  expect(renderedIds.has("browser-runtime-card")).toBe(false);
});

test("browser tab shows a loading spinner while a page is loading and clears when finished", () => {
  const view = open();
  const tab = view.tab;
  view.receive({ event: "state", data: { ...state, loading: true } }, cx, tab);
  render(view);
  expect(renderedIds.has("browser-tab-loading-" + tab.id)).toBe(true);
  view.receive({ event: "state", data: { ...state, loading: false, title: "Loaded App" } }, cx, tab);
  render(view);
  expect(renderedIds.has("browser-tab-loading-" + tab.id)).toBe(false);
});

test("batch annotations can be cancelled after reload or leaving Design, including the pin being edited", async () => {
  const view = open();
  liveDraft(view);
  view.toggleBatch(cx);
  noteKey(view, "enter");
  await tasks.at(-1);
  const [pin] = view.pins();
  view.receive({ event: "annotation-open", data: { id: pin.id } }, cx);
  view.noteInput.writeText("Unfinished edit.");
  view.receive({ event: "state", data: { ...state, inspecting: true, loading: true } }, cx);
  view.receive({ event: "state", data: { ...state, inspecting: true } }, cx);
  click(view, "browser-design-mode");
  await tasks.at(-1);
  view.noteInput.focused = false;
  state = { ...state, inspecting: true };
  click(view, "browser-design-mode");
  await tasks.at(-1);
  expect(view.noteInput.focused).toBe(true);
  click(view, "browser-annotation-queue");
  view.noteInput.focused = false;
  view.receive({ event: "escape" }, cx);
  expect(view.noteInput.focused).toBe(true);
  expect(view.noteContext().menu).toBeNull();
  click(view, "browser-annotation-queue");
  click(view, "browser-cancel-draft");
  expect(view.draft).toBeNull();
  expect(view.pins()).toEqual([pin]);
  expect(pin.note).toBe("Use less padding.");
  expect(annotations.at(-1)?.selected).toEqual([]);

  view.receive({ event: "annotation-open", data: { id: pin.id } }, cx);
  click(view, "browser-annotation-queue");
  click(view, "browser-remove-" + pin.id);
  expect(view.draft).toBeNull();
  expect(view.pins()).toEqual([]);
  expect(annotations.at(-1)).toMatchObject({ pins: [], selected: [] });
  expect(view.noteContext().menu).toBeNull();

  // Even a lone draft can be dismissed while Design is off.
  draftNote(view);
  view.receive({ event: "state", data: { ...state, inspecting: false } }, cx);
  click(view, "browser-annotation-queue");
  click(view, "browser-cancel-draft");
  view.receive({ event: "state", data: state }, cx);
  expect(view.draft).toBeNull();
  expect(sends).toEqual([]);
});

test("page Escape cancels an in-progress batch save and a late capture cannot revive it", async () => {
  const view = open();
  liveDraft(view);
  view.toggleBatch(cx);
  noteKey(view, "enter");
  const filing = tasks.at(-1);
  view.receive({ event: "escape" }, cx);
  expect(view.draft).toBeNull();
  expect(view.sending).toBe(false);
  draftNote(view, "New draft.");
  await filing;
  expect(view.pins()).toEqual([]);
  expect(view.draftPin().note).toBe("New draft.");
  noteKey(view, "escape");
  expect(view.draft).toBeNull();
  expect(view.page.inspecting).toBe(true);
  draftNote(view, "A longer\ncomment.");
  click(view, "browser-note-cancel");
  expect(view.draft).toBeNull();

  // A direct send can still be cancelled until the capture is handed to delivery.
  view.toggleBatch(cx);
  draftNote(view);
  noteKey(view, "enter");
  const capture = tasks.at(-1);
  click(view, "browser-annotation-queue");
  click(view, "browser-cancel-draft");
  await capture;
  expect(view.draft).toBeNull();
  expect(sends).toEqual([]);
});

test("removing the last queued annotation closes the Send dropdown and backdrop dismisses open menus", () => {
  const view = open();
  draftNote(view, "Temporary note.");
  queueDraft(view);
  openMenu(view, "queue");
  render(view);
  expect(renderedIds.has("browser-annotation-menu")).toBe(true);
  expect(renderedIds.has("browser-annotation-menu-backdrop")).toBe(true);
  click(view, "browser-remove-" + view.pins()[0].id);
  expect(view.pins()).toEqual([]);
  expect(view.noteContext().menu).toBeNull();
  const text = render(view);
  expect(renderedIds.has("browser-annotation-menu")).toBe(false);
  expect(text.has("To t2")).toBe(false);

  // Clicking outside dismisses any open inspector/browser menu.
  openMenu(view, "settings");
  render(view);
  expect(renderedIds.has("browser-annotation-menu")).toBe(true);
  click(view, "browser-annotation-menu-backdrop");
  expect(view.noteContext().menu).toBeNull();
  render(view);
  expect(renderedIds.has("browser-annotation-menu")).toBe(false);
});

test("annotation composer starts compact and immediately expands with organized bottom controls as text grows", () => {
  const view = open();
  view.page.inspecting = true;
  view.previewSize = { width: 760, height: 520 };
  view.receive({ event: "selection", data: { kind: "pick", viewport: view.previewSize,
    element: { selector: "header > img", tag: "img", rect: { x: 40, y: 60, width: 160, height: 42 } },
  } }, cx);
  render(view);
  expect(renderedIds.has("browser-note-compact")).toBe(true);
  expect(renderedIds.has("browser-note-expanded")).toBe(false);
  expect(renderedText.has("Batch")).toBe(false);
  expect(renderedLabels.get("browser-batch-edits")).toBe("Batch edits off");
  expect(renderedIds.has("browser-note-drop-hint")).toBe(true);
  expect([...dropHandlers.keys()]).toEqual(["browser-note-drop-target"]);
  const compactWidth = parseFloat(String(renderedSizing.get("browser-anchored-editor")?.w)) / 100 * view.previewSize.width;
  expect(compactWidth).toBeCloseTo(380, 0);
  expect(renderedSizing.get("browser-anchored-editor")?.h).toBeUndefined();

  // As soon as the message grows, the composer immediately widens and moves controls to the bottom footer.
  view.noteInput.writeText("Design a beautiful logo for this app matching the guideline and design system of this app");
  render(view);
  expect(renderedIds.has("browser-note-expanded")).toBe(true);
  expect(renderedIds.has("browser-note-footer")).toBe(true);
  expect(renderedIds.has("browser-batch-edits")).toBe(true);
  expect(renderedText.has("Batch")).toBe(true);
  expect(renderedText.has("⇧↵")).toBe(false);
  expect(renderedIds.has("browser-send-note")).toBe(true);
  const expandedWidth = parseFloat(String(renderedSizing.get("browser-anchored-editor")?.w)) / 100 * view.previewSize.width;
  expect(expandedWidth).toBeCloseTo(420, 0);
  expect(renderedSizing.get("browser-anchored-editor")?.h).toBeUndefined();

  view.noteInput.writeText("Short again");
  render(view);
  expect(renderedIds.has("browser-note-compact")).toBe(true);
});

test("zoomed annotations move above the selection as native text wraps and back below after deletion", () => {
  appZoom = 1.25;
  const view = open();
  view.page.inspecting = true;
  view.previewSize = { width: 760, height: 520 };
  view.receive({ event: "selection", data: { kind: "pick", viewport: view.previewSize,
    element: { selector: "textarea", tag: "textarea", rect: { x: 40, y: 300, width: 160, height: 42 } },
  } }, cx);
  view.noteInput.writeText("W".repeat(29));
  const editor = "browser-anchored-editor";
  render(view);
  const measured = (height: number) => {
    sizeHandlers.get(editor)!({ width: 525, height }, cx);
    render(view);
    return renderedSizing.get(editor)!;
  };
  const short = measured(106);
  expect(parseFloat(String(short.w)) / 100 * view.previewSize.width).toBeCloseTo(525);
  expect(short.top).toBeDefined();
  view.noteInput.writeText("W".repeat(95));
  expect(measured(181).bottom).toBeDefined();
  view.noteInput.writeText("W".repeat(29));
  expect(measured(106).top).toBe(short.top);
});

test("a narrow device keeps the same wrapping width when a growing note has to dock", () => {
  const view = open();
  view.page.inspecting = true;
  view.previewSize = { width: 760, height: 520 };
  const viewport = { width: 240, height: 160 };
  view.tab.device = { ...view.tab.device, ...viewport, scale: 1 };
  view.tab.devicePreview = true;
  view.receive({ event: "selection", data: { kind: "pick", viewport,
    element: { selector: "textarea", tag: "textarea", rect: { x: 20, y: 30, width: 120, height: 28 } },
  } }, cx);
  render(view);
  const editor = "browser-anchored-editor";
  sizeHandlers.get(editor)!({ width: 226, height: 44 }, cx);
  render(view);
  expect(renderedIds.has("browser-note-footer")).toBe(true);
  const width = renderedSizing.get(editor)!.w;
  sizeHandlers.get(editor)!({ width: 226, height: 165 }, cx);
  render(view);
  expect(renderedSizing.get("browser-note-dock")!.w).toBe(width);
  sizeHandlers.get("browser-note-dock")!({ width: 226, height: 85 }, cx);
  render(view);
  expect(renderedSizing.get(editor)!.w).toBe(width);
});

test("queue menu grows to keep multi-line send error messages readable without clipping", async () => {
  const view = open();
  view.bodyHeight = 600;
  draftNote(view, "First queued note.");
  queueDraft(view);
  openMenu(view, "queue");
  render(view);
  const before = Number(renderedSizing.get("browser-annotation-menu")?.h ?? 0);
  sendCode = 1;
  view.noteContext().feedback = {
    error: true,
    text: "Couldn't send to Claude Code. The bound agent is not at an idle prompt. Your notes are still here.",
  };
  render(view);
  const after = Number(renderedSizing.get("browser-annotation-menu")?.h ?? 0);
  expect(after - before).toBeGreaterThanOrEqual(60);
});

test("a wrapped send error leaves the docked note free to grow with its contents", () => {
  const view = open();
  view.previewSize = { width: 700, height: 500 };
  draftNote(view, "Short note");
  expect(view.composeLayout(view.draft, view.noteContext()).expanded).toBe(false);
  view.noteContext().feedback = {
    error: true,
    text: "Couldn't send to Claude Code. The bound agent changed or no longer has a verified local prompt. Open that agent or copy the draft.",
  };
  expect(render(view).has(view.noteContext().feedback.text)).toBe(true);
  expect(renderedIds.has("browser-note-expanded")).toBe(true);
  expect(renderedIds.has("browser-note-dock")).toBe(true);
  expect(renderedSizing.get("browser-note-dock")?.h).toBeUndefined();
});

test("sent notes and copied drafts include the active tab's Kavex Browser session ID", async () => {
  const view = open();
  while (timers.length) timers.shift()!();
  liveDraft(view, "Why won't this node drag?");
  click(view, "browser-send-note");
  await tasks.at(-1);
  expect(sends.at(-1)?.[2]).toContain("Kavex Browser session: 1-preview.");
  expect(sends.at(-1)?.[2]).toContain("--session 1-preview");

  // Switching to a second tab updates the session ID used in copied and sent notes.
  view.addTab(cx);
  while (timers.length) timers.shift()!();
  view.applyPage({ ...state, inspecting: true, url: "http://localhost:8082/projects/second" });
  draftNote(view, "Check this second tab.");
  queueDraft(view);
  await tasks.at(-1);
  openMenu(view, "queue");
  click(view, "browser-review");
  click(view, "browser-copy-draft");
  expect(copies.at(-1)).toContain(`Kavex Browser session: 1-${view.tab.id}.`);
  expect(copies.at(-1)).toContain(`--session 1-${view.tab.id}`);
});

test("page dialogs answer from the Browser's own card, Take control pauses the agent, and agent access is kept per space", async () => {
  const view = open();
  view.addressInput.set_value("localhost:5173");
  submitAddress(view);
  await Promise.all(tasks);
  view.receive({ event: "dialog", data: { kind: "prompt", message: "Your name?", defaultText: "Ada", url: "http://localhost:5173/" } }, cx);
  render(view);
  expect(renderedText.has("localhost:5173 says") && renderedText.has("Your name?")).toBe(true);
  expect(view.tab.dialog.input.value()).toBe("Ada");
  view.tab.dialog.input.set_value("Grace");
  click(view, "browser-dialog-accept");
  await Promise.all(tasks);
  view.receive({ event: "dialog", data: { kind: "beforeunload", message: "", url: "http://localhost:5173/" } }, cx);
  render(view);
  expect(renderedText.has("Leave this page?")).toBe(true);
  click(view, "browser-dialog-dismiss");
  await Promise.all(tasks);
  expect(calls.filter(call => call.method === "dialog")).toEqual([
    { method: "dialog", params: { accept: true, text: "Grace" } }, { method: "dialog", params: { accept: false } },
  ]);
  expect(view.tab.dialog).toBeNull();
  expect(render(view).has("Leave this page?")).toBe(false);

  view.chromeWidth = 680;
  view.receive({ event: "agent", data: { terminal: "t1", paused: false } }, cx);
  expect(render(view).has("T1") && renderedText.has("Take control")).toBe(true);
  expect(renderedLabels.get("browser-agent-chip")).toBe("T1 is using this page");
  expect(renderedIds.has("browser-agent-seam")).toBe(true);
  click(view, "browser-take-control");
  await Promise.all(tasks);
  view.receive({ event: "agent", data: { terminal: "t1", paused: true } }, cx);
  expect(render(view).has("Let T1 continue")).toBe(true);
  expect(renderedLabels.get("browser-agent-chip")).toBe("You have control. T1 waits for you.");
  view.chromeWidth = 440;
  expect(render(view).has("Continue") && !renderedText.has("Let T1 continue")).toBe(true);
  view.chromeWidth = 680;
  click(view, "browser-agent-continue");
  await Promise.all(tasks);
  expect(calls.filter(call => call.method === "control")).toEqual([
    { method: "control", params: { paused: true } }, { method: "control", params: { paused: false } },
  ]);

  view.receive({ event: "agent", data: { terminal: "t1", paused: false } }, cx);
  openMenu(view, "browser");
  click(view, "browser-agent-access");
  expect(sharedValues.get("browser.agent-access")).toEqual({ project: false });
  render(view);
  expect(renderedIds.has("browser-agent-chip")).toBe(false);
  click(view, "browser-agent-access");
  expect(sharedValues.get("browser.agent-access")).toEqual({});
  render(view);
  expect(renderedIds.has("browser-agent-chip")).toBe(true);
});
