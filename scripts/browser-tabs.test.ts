import { beforeEach, expect, mock, test } from "bun:test";

type Click = (event: unknown, context: typeof cx) => void;
type Page = { url: string; title: string; canBack?: boolean; canForward?: boolean };
type Event = { event: string; data: Page | { token: string; activate: boolean } };
type Call = { id: string; method: string; params?: { url?: string; token?: string } };

let clicks: Map<string, Click>, actions: Map<string, Click>, texts: string[], surfaces: string[];
let active: string, released: string[], focused: string[], addressFocus: number;
let calls: Call[], commands: { name: string; args?: unknown }[], tasks: Promise<unknown>[], timers: (() => void)[];
let waiting: Map<string, (event: Event) => void>;
let request: (call: Call) => Page | Promise<Page>;
let contextSpace: string, contextTerminal: string;
let contextAgent: string | null, contextLayout: any, liveTerminals: string[], retainedTerminals: string[];
let hostProps: Record<string, unknown>;
type Opening = { serial: number; owner: [string, string]; url: string; localStartup: boolean; background: boolean; byTerminal?: boolean };
let openings: Opening[];
let otherSpaces: { id: string; machine: string }[];

function element() {
  let id: string;
  const node: any = new Proxy({}, {
    get(_, key) {
      if (key === "when") return (show: boolean, build: (el: any) => any) => show ? build(node) : node;
      if (key === "id") return (value: string) => { id = value; return node; };
      if (key === "on_click") return (handler: Click) => { clicks.set(id, handler); return node; };
      if (key === "on_action") return (action: string, handler: Click) => { actions.set(action, handler); return node; };
      if (key === "child") return (child: unknown) => { if (typeof child === "string") texts.push(child); return node; };
      return () => node;
    },
  });
  return node;
}

class Field {
  v: string;
  placeholder: string;
  handlers = new Map<string, Function>();
  constructor({ value = "", placeholder = "" }: { value?: string; placeholder?: string }) { this.v = value; this.placeholder = placeholder; }
  static new(options: { value?: string; placeholder?: string }) { return new Field(options); }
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
  agents: () => [], terminals: () => liveTerminals.map(address => ({ address })),
  panes: () => retainedTerminals.map(terminal => ({ terminal })),
  focused: () => ({ terminal: contextTerminal, agent: contextAgent }), spaces: () => [{ active: true, id: contextSpace }, ...otherSpaces],
  window: () => ({ platform: "windows" }), layout: () => contextLayout, props: () => hostProps,
  shared: (key: string) => key === "browser.open" ? openings.shift() ?? null : null,
  setShared: () => {}, openOverlay: () => {}, nextCommand: () => new Promise(() => {}),
  run: (name: string, args?: unknown) => { commands.push({ name, args }); }, hc: () => { throw new Error("unexpected send"); }, notify: () => {},
}));
const { default: Browser } = await import("../defaults/mods/browser/main.js");
const { MAX_CLOSED, pushClosed, readRestore, restoreEntry } = await import("../defaults/mods/browser/tabs.js");
const cx = {
  focus_handle: () => ({ focus() {} }), notify() {},
  spawn: (run: Function) => { tasks.push(run(cx)); },
  timer: { after: (_ms: number, f: Function) => { timers.push(() => f(cx)); } },
};

const url = (name: string) => `http://localhost:5173/${name}`;

beforeEach(() => {
  contextSpace = "project"; contextTerminal = "t1";
  contextAgent = null; contextLayout = null; liveTerminals = ["t1", "t2", "t3"];
  retainedTerminals = [];
  hostProps = {};
  openings = []; otherSpaces = [];
  clicks = new Map(); actions = new Map(); texts = []; surfaces = [];
  active = ""; released = []; focused = []; addressFocus = 0;
  calls = []; commands = []; tasks = []; timers = []; waiting = new Map();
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
function render(view: any) { clicks.clear(); actions.clear(); texts = []; surfaces = []; view.render(cx); }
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

function switchContext(view: any, space: string, terminal: string) {
  contextSpace = space; contextTerminal = terminal;
  render(view); runTimers(); render(view);
}

test("focused-agent layouts follow the shown agent but hidden agent blocks do not", async () => {
  const view = open(), terminal = active;
  await go(view, url("terminal"));
  contextAgent = "t2";
  contextLayout = { type: "stack", active: "terminal", children: [
    { id: "terminal", type: "block", content: { tab: "focused" } },
    { id: "agent", type: "block", content: { agent: "focused" } },
  ] };
  render(view); runTimers();
  expect(active).toBe(terminal);
  contextLayout.active = "agent";
  render(view); runTimers();
  expect(active).not.toBe(terminal);
  expect(view.page.url).toBe("");
  await go(view, url("agent-two"));
  contextAgent = "t3";
  render(view); runTimers();
  expect(view.page.url).toBe("");
  contextAgent = "t2";
  render(view); runTimers();
  expect(view.page.url).toBe(url("agent-two"));
});

test("legacy notes are claimed once and closed owners require explicit note recovery", () => {
  const old = { id: "old", note: "Keep the evidence", delivery: { tab: "old-scope", target: { address: "t1" } } };
  localStorage.setItem("browser.notes", JSON.stringify({ project: [old] }));
  const view = open(), owner = view.owner;
  expect(view.pins()).toHaveLength(1);
  expect(JSON.parse(localStorage.getItem("browser.notes")!).project[0].delivery.owner).toBe(owner);
  switchContext(view, "project", "t2");
  expect(view.pins()).toEqual([]);
  liveTerminals = ["t2", "t3"];
  retainedTerminals = ["t1"];
  expect(view.pins()).toEqual([]);
  retainedTerminals = [];
  const recovered = view.pins();
  expect(recovered).toHaveLength(1);
  expect(recovered[0]).toMatchObject({ note: old.note, delivery: { owner, target: { address: "t1" } } });
  expect(view.pinMatches(recovered[0], view.tab, { address: "t1" })).toBe(false);
});

test("remounting on another owner never reuses its preview and cold start restores only that owner's URL", async () => {
  const view = open(), first = active;
  await go(view, url("one"));
  contextTerminal = "t2";
  const other = open();
  expect(active).not.toBe(first);
  expect(other.page.url).toBe("");
  await go(other, url("two"));
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });
  calls = [];
  const reopened = open();
  await tasks.at(-1);
  expect(reopened.page.url).toBe(url("two"));
  expect(calls.filter(call => call.method === "navigate").map(call => call.params?.url)).toEqual([url("two")]);
});

test("a standalone Browser copy keeps its owner when focus moves into its own mod tab on remount", async () => {
  hostProps = { browserTab: true, pane: "browser-pane" };
  const view = open();
  await go(view, url("standalone"));
  const owner = view.owner, first = active;
  contextTerminal = "browser-mod-tab";
  request = () => ({ url: url("standalone"), title: "Retained" });
  const reopened = open();
  expect(reopened.owner).toBe(owner);
  await tasks.at(-1);
  expect(active).toBe(first);
  expect(reopened.page.url).toBe(url("standalone"));
  expect(calls.filter(call => call.method === "navigate")).toHaveLength(1);
});

test("spaces and agents keep separate live tabs without navigating on return", async () => {
  const view = open(), first = active;
  await go(view, url("digital-twin"));
  click(view, "browser-new-tab");
  const second = active;
  await go(view, url("digital-twin-two"));
  view.addressInput.set_value("unfinished twin address");
  switchContext(view, "fleet", "t2");
  expect(view.tabs).toHaveLength(1);
  expect(view.page.url).toBe("");
  expect([first, second]).not.toContain(active);
  await go(view, url("fleet"));
  const fleet = active;
  switchContext(view, "fleet", "t3");
  expect(view.page.url).toBe("");
  expect(active).not.toBe(fleet);
  await go(view, url("fleet-agent-two"));
  calls = [];
  switchContext(view, "project", "t1");
  expect(view.tabs.map((tab: any) => tab.id)).toEqual([first, second]);
  expect(active).toBe(second);
  expect(view.page.url).toBe(url("digital-twin-two"));
  expect(view.addressInput.value()).toBe("unfinished twin address");
  switchContext(view, "fleet", "t2");
  expect(active).toBe(fleet);
  expect(view.page.url).toBe(url("fleet"));
  expect(calls.filter(call => ["navigate", "reload", "state"].includes(call.method))).toEqual([]);
  expect(released).toEqual([]);
});

test("a background terminal opens its own preview without replacing my page or address edit", async () => {
  const view = open(), mine = active;
  await go(view, url("mine"));
  view.addressInput.set_value("still typing");
  const focus = addressFocus;
  focused = []; calls = [];
  openings.push({ serial: 1, owner: ["fleet", "t2"], url: url("worker"), localStartup: true, byTerminal: true, background: true });
  view.receive({ event: "open" }, cx);
  await tasks.at(-1);
  runTimers(); render(view);
  expect(view.page.url).toBe(url("mine"));
  expect(view.addressInput.value()).toBe("still typing");
  expect(surfaces).toEqual([mine]);
  expect(active).toBe(mine);
  expect(addressFocus).toBe(focus);
  expect(focused).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ method: "navigate", params: { url: url("worker"), localStartup: true, owner: ["fleet", "t2"] } });
  expect(calls[0].id).not.toBe(mine);
  switchContext(view, "fleet", "t2");
  expect(active).toBe(calls[0].id);
  expect(view.page.url).toBe(url("worker"));
  expect(calls).toHaveLength(1);
  switchContext(view, "project", "t1");
  expect(view.page.url).toBe(url("mine"));
  expect(view.addressInput.value()).toBe("still typing");
});

test("a cold background open and another agent's request both load without focusing a blank panel", async () => {
  openings.push(
    { serial: 1, owner: ["project", "t2"], url: url("split"), localStartup: true, byTerminal: true, background: true },
    { serial: 2, owner: ["fleet", "t3"], url: url("fleet"), localStartup: true, byTerminal: true, background: true },
  );
  const view = open(), mine = active;
  await tasks.at(-1);
  expect(addressFocus).toBe(0);
  expect(view.page.url).toBe("");
  expect(calls.map(c => c.params?.url)).toEqual([url("split"), url("fleet")]);
  expect(new Set([mine, ...calls.map(c => c.id)]).size).toBe(3);
  switchContext(view, "project", "t2");
  expect(view.page.url).toBe(url("split"));
  switchContext(view, "fleet", "t3");
  expect(view.page.url).toBe(url("fleet"));
});

test("a cold background open leaves my saved page unloaded until I show Browser", async () => {
  const body = { id: "panel-body", type: "stack", active: "files" };
  contextLayout = { id: "panel", hidden: true, children: [body] };
  localStorage.setItem('browser.last-address:["project","t1"]', url("saved"));
  openings.push({ serial: 1, owner: ["project", "t2"], url: url("worker"), localStartup: true, byTerminal: true, background: true });
  const view = open();
  await tasks.at(-1);
  render(view); runTimers(); // GPUI can render a retained hidden copy.
  contextLayout.hidden = false;
  render(view); runTimers();
  expect(calls.map(c => c.params?.url)).toEqual([url("worker")]);
  body.active = "browser";
  render(view); runTimers();
  await tasks.at(-1);
  expect(view.page.url).toBe(url("saved"));
  expect(calls.map(c => c.params?.url)).toEqual([url("worker"), url("saved")]);
});

test("a queued open follows the caller's selected Browser tab across a focus change", async () => {
  const view = open(), first = active;
  await go(view, url("reference"));
  click(view, "browser-new-tab");
  const second = active;
  await go(view, url("previous"));
  openings.push({ serial: 1, owner: ["project", "t1"], url: url("next"), localStartup: true, byTerminal: true, background: false });
  switchContext(view, "project", "t2");
  await go(view, url("mine"));
  const mine = active;
  calls = []; focused = [];
  view.receive({ event: "open" }, cx);
  await tasks.at(-1);
  expect(active).toBe(mine);
  expect(view.page.url).toBe(url("mine"));
  expect(calls).toEqual([{ id: second, method: "navigate", params: { url: url("next"), localStartup: true, owner: ["project", "t1"] } }]);
  switchContext(view, "project", "t1");
  expect(active).toBe(second);
  expect(view.tabs.map((tab: any) => [tab.id, tab.page.url])).toEqual([[first, url("reference")], [second, url("next")]]);
  expect(focused).toEqual([]);
});

test("a standalone Browser opened in another space is pinned to the caller before mounting", async () => {
  hostProps = { browserTab: true, browserOwner: ["fleet", "t2"] };
  openings.push({ serial: 1, owner: ["fleet", "t2"], url: url("fleet"), localStartup: true, byTerminal: true, background: true });
  const view = open();
  await tasks.at(-1);
  expect(view.owner).toBe(JSON.stringify(["fleet", "t2"]));
  expect(view.tab.ownerSpace).toBe("fleet");
  expect(view.page.url).toBe(url("fleet"));
  expect(addressFocus).toBe(0);
  expect(focused).toEqual([]);
  switchContext(view, "fleet", "browser-mod-tab");
  expect(view.page.url).toBe(url("fleet"));
  expect(calls).toHaveLength(1);
});

test("opening without a URL in another terminal never focuses the visible address field", async () => {
  const view = open();
  await go(view, url("mine"));
  const focus = addressFocus;
  calls = [];
  openings.push({ serial: 1, owner: ["fleet", "t2"], url: "", localStartup: true, byTerminal: true, background: true });
  view.receive({ event: "open" }, cx);
  runTimers();
  expect(addressFocus).toBe(focus);
  expect(view.page.url).toBe(url("mine"));
  expect(calls).toEqual([]);
});

test("late navigation and popups stay with the original context", async () => {
  const view = open(), owner = active;
  let finish!: (value: Page) => void;
  request = () => new Promise<Page>(resolve => { finish = resolve; });
  const pending = go(view, url("slow"));
  switchContext(view, "fleet", "t2");
  const fleet = active;
  finish({ url: url("slow"), title: "Twin" });
  await pending;
  request = () => ({ url: url("child"), title: "Twin child" });
  waiting.get(owner)!({ event: "popup", data: { token: "child-token", activate: true } });
  await Promise.resolve(); await tasks.at(-1);
  expect(active).toBe(fleet);
  expect(view.tabs).toHaveLength(1);
  expect(view.page.url).toBe("");
  switchContext(view, "project", "t1");
  expect(view.tabs).toHaveLength(2);
  expect(view.tabs[1].page.title).toBe("Twin child");
});

test("rapid context changes settle on the latest owner and idle renders do no browser work", async () => {
  const view = open(), first = view.tab;
  await go(view, url("one"));
  switchContext(view, "project", "t2");
  await go(view, url("two"));
  const second = view.tab;
  calls = [];
  contextTerminal = "t1"; render(view);
  contextTerminal = "t3"; render(view);
  contextTerminal = "t2"; render(view);
  runTimers();
  expect(view.tab).toBe(second);
  for (let i = 0; i < 100; i++) {
    switchContext(view, "project", i % 2 ? "t2" : "t1");
    expect(view.tab).toBe(i % 2 ? second : first);
  }
  expect(calls.filter(call => ["navigate", "reload", "state"].includes(call.method))).toEqual([]);
  expect(waiting.size).toBe(2);
  expect(released).toEqual([]);
  calls = [];
  for (let i = 0; i < 100; i++) render(view);
  expect(calls).toEqual([]);
});

test("the blank tab and persistent New tab control work before Chromium starts", () => {
  const view = open();
  const opening = active;
  expect(opening).toBe("preview");
  expect(view.addressInput.placeholder).toBe("Type a URL");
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

test("close retires inactive or selected sessions, and closes Browser after the last", async () => {
  const view = open(), first = active;
  await go(view, url("one"));
  click(view, "browser-new-tab");
  const second = active;
  click(view, "browser-new-tab");
  const third = active;
  click(view, tabButton(second));
  click(view, closeButton(first));
  expect(active).toBe(second);
  expect(commands).toEqual([]);
  click(view, closeButton(second));
  expect(active).toBe(third);
  expect(commands).toEqual([]);
  const focusBeforeLastClose = addressFocus;
  click(view, closeButton(third));
  expect([first, second, third]).not.toContain(active);
  expect(released).toEqual([first, second, third]);
  expect(view.addressInput.value()).toBe("");
  expect(view.page.url).toBe("");
  expect(addressFocus).toBe(focusBeforeLastClose);
  expect(commands).toEqual([{ name: "layout.hide", args: { id: "panel" } }]);
  expect(calls.map(({ method }) => method)).toEqual(["navigate"]);
});

test("closing the last tab closes Browser for pane, tab, and overlay hosts", () => {
  for (const [props, expected] of [
    [{ pane: "browser-pane" }, { name: "pane.close", args: { pane: "browser-pane" } }],
    [{ browserTab: true }, { name: "tab.close", args: undefined }],
    [{ overlay: "browser-overlay" }, { name: "overlay.close", args: { id: "browser-overlay" } }],
  ] as const) {
    commands = [];
    hostProps = { ...props };
    const view = open(), only = active;
    click(view, closeButton(only));
    expect(commands).toEqual([expected]);
  }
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

test("restarting the app restores the tabs unloaded, loads the selected one and the rest when picked", async () => {
  const view = open();
  await go(view, url("first"));
  click(view, "browser-new-tab");
  await go(view, url("second"));
  const saved = JSON.parse(localStorage.getItem("browser.saved-tabs")!);
  localStorage.setItem("browser.saved-tabs", JSON.stringify({ ...saved, '["gone","t9"]': saved[view.owner], '["mini/s1","t1"]': saved[view.owner] }));
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });
  calls = [];
  request = ({ method, params }) => method === "state"
    ? { url: url("first"), title: "Old preview session" }
    : { url: params!.url!, title: "Last selected" };
  const reopened = open();
  await tasks.at(-1);
  expect(reopened.addressInput.value()).toBe(url("second"));
  expect(reopened.tabs.map((tab: any) => [tab.lastAddress, tab.started])).toEqual([[url("first"), false], [url("second"), true]]);
  expect(calls).toEqual([{ id: reopened.tab.id, method: "navigate", params: { url: url("second") } }]);
  // Another machine's space may still be loading: it goes only once that machine's spaces are here without it.
  const savedOwners = () => Object.keys(JSON.parse(localStorage.getItem("browser.saved-tabs")!)).sort();
  expect(savedOwners()).toEqual([reopened.owner, '["mini/s1","t1"]'].sort());
  otherSpaces = [{ id: "mini/s2", machine: "mini" }];
  render(reopened);
  expect(savedOwners()).toEqual([reopened.owner]);
  click(reopened, tabButton(reopened.tabs[0].id));
  await tasks.at(-1);
  expect(calls.at(-1)).toEqual({ id: reopened.tabs[0].id, method: "navigate", params: { url: url("first") } });

  // An install from before tab restore has only the selected address.
  localStorage.setItem("browser.saved-tabs", "{}");
  localStorage.setItem("browser.last-address:" + reopened.owner, url("older"));
  calls = [];
  const upgraded = open();
  await tasks.at(-1);
  expect(upgraded.tabs.map((tab: any) => tab.lastAddress)).toEqual([url("older")]);
  expect(calls).toEqual([{ id: "preview", method: "navigate", params: { url: url("older") } }]);

  expect(readRestore('{"o":{"tabs":[{"url":"javascript:alert(1)","title":7}],"active":9}}')).toEqual({ o: { tabs: [{ url: "" }], active: 0, closed: [] } });
  expect(readRestore("not json")).toEqual({});
  const many = Array.from({ length: 25 }, (_, i) => ({ url: url(String(i)) }));
  expect(restoreEntry(many, 24, []).tabs[0].url).toBe(url("5"));
  expect(restoreEntry(many, 24, []).active).toBe(19);
  const closed = many.reduce((list: any[], tab) => pushClosed(list, { lastAddress: tab.url, page: {} }, 0), []);
  expect(closed).toHaveLength(MAX_CLOSED);
});

test("Cmd/Ctrl+Shift+T and Browser options reopen closed tabs in place, also after a restart", async () => {
  const view = open();
  for (const [i, name] of ["one", "two", "three"].entries()) {
    if (i) click(view, "browser-new-tab");
    request = ({ params }) => ({ title: name.toUpperCase(), url: params?.url ?? "about:blank" });
    await go(view, url(name));
  }
  const [, two, three] = view.tabs.map((tab: any) => tab.id);
  click(view, closeButton(two));
  click(view, closeButton(three));
  Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: () => null, setItem() {} } });
  const reopened = open();
  await tasks.at(-1);
  calls = [];
  request = ({ params }) => ({ title: "Loaded", url: params?.url ?? "about:blank" });
  render(reopened);
  actions.get("browser.reopen-tab")!({}, cx);
  expect(reopened.tab.page.title).toBe("THREE");
  await tasks.at(-1);
  expect(reopened.tabs.map((tab: any) => tab.lastAddress)).toEqual([url("one"), url("three")]);
  expect(calls).toEqual([{ id: reopened.tab.id, method: "navigate", params: { url: url("three") } }]);
  click(reopened, "browser-overflow");
  click(reopened, "browser-reopen-tab");
  expect(reopened.tabs.map((tab: any) => tab.lastAddress)).toEqual([url("one"), url("two"), url("three")]);
  expect(reopened.addressInput.value()).toBe(url("two"));
  click(reopened, "browser-overflow");
  expect(clicks.has("browser-reopen-tab")).toBe(false);

  // Closing the last tab leaves a blank one; reopening takes its place.
  for (const tab of [...reopened.tabs]) click(reopened, closeButton(tab.id));
  render(reopened);
  actions.get("browser.reopen-tab")!({}, cx);
  expect(reopened.tabs.map((tab: any) => tab.lastAddress)).toEqual([url("three")]);
  expect(released).not.toContain(reopened.tab.id);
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
