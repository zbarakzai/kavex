import { beforeEach, expect, mock, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, relative, resolve } from "node:path";

type Element = { id?: string; click?: (e: unknown, cx: unknown) => void; keyDown?: (e: unknown, cx: unknown) => void; children: unknown[] };
function element(): any {
  const data: Element = { children: [] };
  const view: any = new Proxy({}, { get: (_, key) => {
    if (key === "data") return data;
    return (...args: any[]) => {
      if (key === "id") data.id = args[0];
      if (key === "on_click") data.click = args[0];
      if (key === "on_key_down") data.keyDown = args[0];
      if (key === "child") data.children.push(args[0]);
      if (key === "children") data.children.push(...args[0]);
      if (key === "when" && args[0]) args[1](view);
      return view;
    };
  } });
  return view;
}

const themeFile = JSON.parse(readFileSync(new URL("../defaults/themes/kavex.json", import.meta.url), "utf8"));
const colors = { background: themeFile.background, ...themeFile.colors };
const button = (e: any, id: string): Element | undefined =>
  e?.data?.id === id ? e.data : e?.data?.children.map((child: any) => button(child, id)).find(Boolean);
const words = (e: any): string => typeof e === "string" ? e : e?.data?.children.map(words).join(" ") ?? "";
const ok = (body: unknown) => ({ code: 0, stdout: JSON.stringify(body) });
const fail = (code: string, reason?: string) => ({ code: 1, stdout: JSON.stringify({ ok: false, code, reason }) });
const descriptor = { enabled: true, node: "/usr/bin/node", runtime: "/app/recovery-runtimes/bundle/runtime.mjs", db: "/state/recovery.sqlite" };
const pending = { agent: "pi", terminalId: "t1", enrollmentId: "e1", phase: "pending", native: true, automatic: false, ownerAlive: true, attemptId: "a1", revision: 7 };
const keptTerminal = { address: "t1", keep: true, state: "live", labels: { "kavex.recovery-enrollment": "e1" } };
let disk: string | null;
let section: string;
let layoutName: string;
let status: any;
let calls: string[][];
let commands: [string, unknown][];
let clipboard: string[];
let focuses: number;
let tasks: Promise<unknown>[];
let failNext: string | null;
let shownTerminal: typeof keptTerminal;
let openTerminals: { address: string }[];
let shownPanes: { pane: string; terminal: string; tab: string; program: { shell: boolean } }[];
let coreTerminal: typeof keptTerminal;
let coreReads: string[][];
let shownSpaces: { id: string; machine: string | null; active: boolean }[];
let resumeTickets: Map<string, string>;
let resumeFailure: string | null;
let observeResume: () => void;
let installed: typeof descriptor;
let closed: string[];
let timers: number[];
let writeFailure: boolean;

mock.module("gpui-kit", () => ({ View: class {}, div: element, svg: element, image: element }));
mock.module("gpui-base", () => ({ h_flex: element, v_flex: element, InputState: { new: () => ({ on() {} }) }, Input: { new: element } }));
mock.module("herdr", () => ({
  hc: async (args: string[]) => {
    if (args[0] === "get") {
      coreReads.push(args);
      return ok(openTerminals.find(t => t.address === args[1]) ?? coreTerminal);
    }
    return ok({ core: { id: "core-one", name: "This name is mutable" } });
  },
  exec: async (_program: string, argv: string[]) => {
    calls.push(argv);
    const action = argv.at(4);
    if (action === "policy" || action === "decide") {
      if (failNext) return fail(failNext);
      return ok({ ok: true });
    }
    if (action === "status") return ok(status);
    if (action === "resume-claim") {
      const ticket = String(resumeTickets.size + 1).repeat(64);
      resumeTickets.set(ticket, argv[6]!);
      return ok({ ok: true, ticket });
    }
    if (action === "resume-result") {
      observeResume();
      return ok(resumeTickets.get(argv[5]!) === resumeFailure
        ? { ok: true, state: "failed", detail: "program-unavailable" } : { ok: true, state: "opened" });
    }
    if (argv[1] === "/app") return ok({ ...installed, status });
    return ok(descriptor);
  },
  appHome: () => "/app",
  home: () => "/home/person",
  readTextFile: async (path: string) => path.endsWith("recovery-machines.json") ? disk : null,
  writeTextFile: async (path: string, text: string, expected: string | null) => {
    if (writeFailure) throw new Error("The recovery setting could not be saved.");
    expect(path).toBe("/app/recovery-machines.json");
    expect(expected).toBe(disk);
    disk = text;
  },
  terminals: () => [shownTerminal, ...openTerminals],
  panes: () => shownPanes,
  spaces: () => shownSpaces,
  window: () => ({ platform: "linux" }),
  theme: () => colors,
  fonts: () => [],
  updates: () => ({ app: {}, core: {} }),
  settings: () => ({}),
  layouts: () => [],
  layout: () => ({ name: layoutName }),
  shared: () => null,
  setShared: () => { throw new Error("Policy belongs to the helper"); },
  playSound: () => {},
  props: () => ({ overlay: "overlay", section }),
  run: (name: string, args: unknown) => commands.push([name, args]),
  closeOverlay: (id: string) => closed.push(id),
}));

const { default: Settings } = await import("../defaults/frame/settings/main.js");
const { default: Recovery, copyCommand } = await import("../defaults/frame/settings/recovery.js");
const cx = {
  notify() {},
  spawn(task: (cx: unknown) => Promise<unknown>) { tasks.push(task(cx)); },
  timer: { every(ms: number) { timers.push(ms); } },
  async sleep() {},
  focus_handle: () => ({ focus() { focuses++; } }),
  read_from_clipboard() { return clipboard.at(-1); },
  write_to_clipboard(text: string) { clipboard.push(text); },
};
async function settle() {
  while (tasks.length) await Promise.all(tasks.splice(0));
}
async function open(View: any) {
  const view = new View();
  view.init({}, cx);
  await settle();
  return () => view.render(cx);
}
async function click(draw: () => any, id: string) {
  const el = button(draw(), id);
  expect(el?.click).toBeFunction();
  el!.click!({}, cx);
  await settle();
}
beforeEach(() => {
  disk = JSON.stringify({ version: 1, machines: { "core-one": descriptor } });
  section = "recovery";
  layoutName = "main";
  status = { ok: true, resumeVersion: 1, policy: { mode: "ask", revision: 4 }, invocations: [] };
  calls = [];
  commands = [];
  clipboard = [];
  tasks = [];
  focuses = 0;
  failNext = null;
  shownTerminal = keptTerminal;
  openTerminals = [];
  shownPanes = [];
  coreTerminal = keptTerminal;
  coreReads = [];
  shownSpaces = [{ id: "local-space", machine: null, active: true }];
  resumeTickets = new Map();
  resumeFailure = null;
  observeResume = () => {};
  installed = descriptor;
  closed = [];
  timers = [];
  writeFailure = false;
});

test("Resume all uses one ticket per eligible session and continues after a failed launch", async () => {
  shownSpaces = [{ id: "remote/space", machine: "remote", active: true }, { id: "local-space", machine: null, active: false }];
  openTerminals = ["old-c", "old-x", "old-a", "alias-a", "live"].map(address => ({ address }));
  const common = { phase: "lost", ownerAlive: false, canResume: true, revision: 8 };
  status.invocations = [
    { ...common, agent: "claude", terminalId: "old-c", enrollmentId: "e-c", recordId: "rc", resumeKey: "one" },
    { ...common, agent: "codex", terminalId: "old-x", enrollmentId: "e-x", recordId: "rx", resumeKey: "two" },
    { ...common, agent: "antigravity", terminalId: "old-a", enrollmentId: "e-a", recordId: "ra", resumeKey: "three" },
    { ...common, agent: "antigravity", terminalId: "alias-a", enrollmentId: "e-aa", recordId: "alias", resumeKey: "three" },
    { ...common, agent: "codex", terminalId: "live", enrollmentId: "e-live", recordId: "live", ownerAlive: true, canResume: false },
  ];
  resumeFailure = "rx";
  const draw = await open(Recovery);
  const progress: string[] = [];
  observeResume = () => progress.push(words(draw()));
  expect(words(draw())).toContain("3 ready");
  expect(button(draw(), "recovery-open-e-live")).toBeUndefined();
  await click(draw, "recovery-resume-all");
  expect(calls.filter(args => args[4] === "resume-claim").map(args => args.slice(5))).toEqual([
    ["core-one", "rc", "8"], ["core-one", "rx", "8"], ["core-one", "alias", "8"],
  ]);
  expect(commands).toEqual(["Claude Code", "Codex", "Antigravity"].map((name, index) => ["tab.new", {
    name, space: "local-space", folder: "/home/person", background: index > 0,
    argv: [descriptor.node, descriptor.runtime, "resume-start", descriptor.db, String(index + 1).repeat(64)],
  }]));
  // The running session is not part of the batch at all.
  expect(words(draw())).toContain("2 opened · 0 skipped · 1 failed");
  expect(progress).toHaveLength(3);
  expect(progress[0]).toContain("Resuming Claude Code");
  expect(progress[1]).toContain("Resuming Codex");
  expect(progress[2]).toContain("Resuming Antigravity");
  expect(words(draw())).toContain("Kavex could not find this command");
  expect(clipboard).toEqual([]);
});

test("Resume all leaves clean exits and closed tabs to their own Resume", async () => {
  openTerminals = [{ address: "t-open" }, { address: "t-exited" }];
  const common = { agent: "claude", ownerAlive: false, canResume: true, revision: 3 };
  status.invocations = [
    { ...common, phase: "lost", terminalId: "t-open", enrollmentId: "e-open", recordId: "open", resumeKey: "open" },
    { ...common, phase: "ended", terminalId: "t-exited", enrollmentId: "e-exited", recordId: "exited", resumeKey: "exited" },
    { ...common, phase: "failed", terminalId: "t-closed", enrollmentId: "e-closed", recordId: "closed", resumeKey: "closed" },
  ];
  const draw = await open(Recovery);
  expect(words(draw())).toContain("1 ready");
  for (const id of ["e-open", "e-exited", "e-closed"]) expect(button(draw(), `recovery-open-${id}`)).toBeDefined();
  await click(draw, "recovery-resume-all");
  expect(calls.filter(args => args[4] === "resume-claim").map(args => args[6])).toEqual(["open"]);

  calls = [];
  await click(draw, "recovery-open-e-exited");
  expect(calls.filter(args => args[4] === "resume-claim").map(args => args[6])).toEqual(["exited"]);
});

test("Resume all reopens sessions in their own tabs, replaces a restored shell and labels closed and resumed sessions", async () => {
  openTerminals = [{ address: "t-kept" }, { address: "t-busy" }];
  shownPanes = [
    { pane: "p1", terminal: "t-kept", tab: "tab-a", program: { shell: true } },
    { pane: "p2", terminal: "t-busy", tab: "tab-b", program: { shell: false } },
  ];
  const common = { agent: "claude", phase: "lost", ownerAlive: false, canResume: true, revision: 2 };
  status.invocations = [
    { ...common, terminalId: "t-kept", enrollmentId: "e-kept", recordId: "kept", resumeKey: "kept" },
    { ...common, terminalId: "t-busy", enrollmentId: "e-busy", recordId: "busy", resumeKey: "busy" },
    { ...common, phase: "failed", detail: "child-signal", terminalId: "t-gone", enrollmentId: "e-gone", recordId: "gone", resumeKey: "gone" },
    { ...common, terminalId: "t-old", enrollmentId: "e-old", recordId: "old", resumeKey: "again", canResume: false },
    { ...common, phase: "active", ownerAlive: true, terminalId: "t-new", enrollmentId: "e-new", recordId: "new", resumeKey: "again", canResume: false },
  ];
  // The app places each split pane in its tab before the agent starts.
  observeResume = () => {
    const [, split] = commands.at(-1) as [string, { pane: string }];
    const tab = shownPanes.find(pane => pane.pane === split.pane)!.tab;
    shownPanes.push({ pane: `${split.pane}-agent`, terminal: "t-agent", tab, program: { shell: false } });
  };
  const draw = await open(Recovery);
  expect(words(draw())).toContain("2 ready");
  for (const text of ["Tab closed", "its tab was closed", "Resumed", "open in another terminal"]) expect(words(draw())).toContain(text);
  expect(words(draw())).not.toContain("Resume failed");
  await click(draw, "recovery-resume-all");
  const argv = (ticket: string) => [descriptor.node, descriptor.runtime, "resume-start", descriptor.db, ticket.repeat(64)];
  expect(commands).toEqual([
    ["pane.split", { pane: "p1", direction: "right", argv: argv("1") }],
    ["pane.close", { pane: "p1" }],
    ["pane.split", { pane: "p2", direction: "right", argv: argv("2") }],
  ]);
  expect(words(draw())).toContain("2 opened · 0 skipped · 0 failed");
});

test("an explicit Resume stages the current helper without enabling new launches and creates a local space when needed", async () => {
  disk = JSON.stringify({ version: 1, machines: { "core-one": { ...descriptor, enabled: false } } });
  installed = { ...descriptor, runtime: "/app/recovery-runtimes/current/runtime.mjs" };
  delete status.resumeVersion;
  status.invocations = [{ agent: "claude", phase: "ended", ownerAlive: false, revision: 7, recordId: "old", enrollmentId: "saved",
    terminalId: "closed", manualCommand: { argv: ["ignored by launch"], cwd: "/saved" } }];
  shownSpaces = [{ id: "remote/space", machine: "remote", active: true }];
  const draw = await open(Recovery);
  status.resumeVersion = 1;
  await click(draw, "recovery-open-saved");
  expect(JSON.parse(disk!).machines["core-one"]).toEqual({ ...installed, enabled: false });
  expect(calls.find(args => args.length === 4 && args[1] === "/app")?.slice(1)).toEqual(["/app", "core-one", descriptor.db]);
  expect(commands).toEqual([["space.new", { machine: null, name: "Recovered sessions", tab: "Claude Code", folder: "/home/person",
    background: false, argv: [installed.node, installed.runtime, "resume-start", descriptor.db, "1".repeat(64)] }]]);
  expect(clipboard).toEqual([]);
});

test("Recovery stays in Settings, supports navigation and closes without a second overlay", async () => {
  for (const layout of ["main", "terminals", "custom"]) {
    layoutName = layout;
    const draw = await open(Settings);
    expect(button(draw(), "st-s-recovery")).toBeDefined();
    expect(button(draw(), "recovery-disable")).toBeDefined();
    expect(button(draw(), "st-recovery-open")).toBeUndefined();
    expect(button(draw(), "recovery-refresh")).toBeUndefined();
    expect(timers).not.toContain(2500);
    await click(draw, "st-s-look");
    expect(button(draw(), "recovery-disable")).toBeUndefined();
    await click(draw, "st-s-recovery");
    expect(button(draw(), "recovery-disable")).toBeDefined();
    expect(commands).toEqual([]);
    expect(closed).toEqual([]);
    await click(draw, "st-close");
    expect(closed).toEqual(["overlay"]);
    closed = [];
  }
});

test("opening Recovery reads but does not enroll, focus or open another overlay", async () => {
  disk = null;
  const draw = await open(Recovery);
  expect(button(draw(), "recovery-enable")).toBeDefined();
  expect(words(draw())).toContain("Save sessions");
  expect(button(draw(), "recovery-refresh")).toBeUndefined();
  expect(timers).toEqual([]);
  expect(words(draw())).not.toContain("After interruption");
  expect([disk, focuses, calls.length, commands.length]).toEqual([null, 0, 0, 0]);
  await click(draw, "recovery-enable");
  expect(JSON.parse(disk!).machines["core-one"]).toEqual(descriptor);
  expect(button(draw(), "recovery-disable")).toBeDefined();
  expect(words(draw())).toContain("After interruption");
  expect(words(draw())).toContain("Ask");
  expect(words(draw())).toContain("New sessions will appear here.");
});

test("Recovery reloads on entry, stays idle on render, and Escape closes Settings", async () => {
  section = "look";
  const draw = await open(Settings);
  expect(calls).toEqual([]);
  await click(draw, "st-s-recovery");
  const reads = () => calls.filter(args => args[4] === "status").length;
  expect(reads()).toBe(1);
  for (let i = 0; i < 20; i++) draw();
  await settle();
  expect(reads()).toBe(1);
  await click(draw, "st-s-look");
  await click(draw, "st-s-recovery");
  expect(reads()).toBe(2);
  draw().data.keyDown({ key: "escape" }, cx);
  expect(closed).toEqual(["overlay"]);
  expect(commands).toEqual([]);
});

test("disposing replaced Settings cannot close its replacement", async () => {
  const previous: any = new Settings();
  previous.init({}, cx);
  await settle();
  const draw = await open(Settings);
  // The native runtime calls an optional close hook while disposing the old
  // view, after app.settings has opened the replacement under the same ID.
  if (typeof previous.close === "function") previous.close(cx);
  await settle();
  expect(closed).toEqual([]);
  expect(button(draw(), "recovery-disable")).toBeDefined();
  await click(draw, "st-close");
  expect(closed).toEqual(["overlay"]);
});

test("the existing recovery command redirects to Settings without its own panel", async () => {
  const { default: Shortcut } = await import("../defaults/mods/session-recovery/main.js");
  const draw = await open(Shortcut);
  expect(closed).toEqual(["overlay"]);
  expect(commands).toEqual([["app.settings", { section: "recovery" }]]);
  expect(words(draw())).toBe("");
});

test("the Settings copy of recovery validation stays identical to the runtime's", () => {
  // The frame and user mods have separate import roots.
  expect(readFileSync("defaults/frame/settings/recovery-shared.js", "utf8"))
    .toBe(readFileSync("defaults/mods/session-recovery/shared.js", "utf8"));
});

test("toggles reuse verified setup and do not launch redundant status processes", async () => {
  const draw = await open(Recovery);
  calls = [];
  await click(draw, "recovery-disable");
  expect(calls).toEqual([]);
  await click(draw, "recovery-enable");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.slice(0, 2)).toEqual(["/app/mods/session-recovery/stage.cjs", "/app"]);
  expect(calls[0]!.at(-1)).toBe(descriptor.db);
  await click(draw, "recovery-disable");
  await click(draw, "recovery-enable");
  expect(calls).toHaveLength(1);
  expect(JSON.parse(disk!).machines["core-one"]).toEqual(descriptor);
});

test("a toggle shows saving immediately and rolls back if persistence fails", async () => {
  const draw = await open(Recovery);
  writeFailure = true;
  button(draw(), "recovery-disable")!.click!({}, cx);
  expect(words(draw())).toContain("Saving…");
  expect(button(draw(), "recovery-enable")).toBeDefined();
  expect(button(draw(), "recovery-enable")!.click).toBeUndefined();
  await settle();
  expect(words(draw())).not.toContain("Saving…");
  expect(words(draw())).toContain("could not be saved");
  expect(button(draw(), "recovery-disable")).toBeDefined();
  expect(JSON.parse(disk!).machines["core-one"]).toEqual(descriptor);
});

test("failed saves and replaced descriptors invalidate verified setup", async () => {
  for (const replace of [false, true]) {
    disk = JSON.stringify({ version: 1, machines: { "core-one": descriptor } });
    calls = [];
    const draw = await open(Recovery);
    await click(draw, "recovery-disable");
    await click(draw, "recovery-enable");
    const setups = () => calls.filter(args => args[1] === "/app").length;
    expect(setups()).toBe(1);
    if (replace) {
      disk = JSON.stringify({ version: 1, machines: { "core-one": { ...descriptor, runtime: "/app/recovery-runtimes/replaced/runtime.mjs" } } });
    } else writeFailure = true;
    await click(draw, "recovery-disable");
    expect(words(draw())).toContain(replace ? "enrollment changed" : "could not be saved");
    writeFailure = false;
    await click(draw, "recovery-disable");
    await click(draw, "recovery-enable");
    expect(setups()).toBe(2);
  }
});

test("policy changes use the displayed revision and refresh a stale choice without retrying it", async () => {
  const draw = await open(Recovery);
  failNext = "stale-policy";
  status.policy = { mode: "workspace-only", revision: 5 };
  await click(draw, "recovery-policy-auto");
  expect(calls.filter(args => args[4] === "policy").map(args => args.slice(4))).toEqual([["policy", "core-one", "auto", "4"]]);
  expect(words(draw())).toContain("changed");
  await click(draw, "recovery-policy-auto");
  expect(calls.filter(args => args[4] === "policy").at(-1)?.slice(4)).toEqual(["policy", "core-one", "auto", "5"]);
});

test("Ask uses the displayed attempt and revision, and a stale click does not send terminal input", async () => {
  status.invocations = [pending];
  const draw = await open(Recovery);
  failNext = "stale-decision";
  status.invocations = [{ ...pending, phase: "approved", revision: 8 }];
  await click(draw, "recovery-resume-a1");
  expect(coreReads).toEqual([["get", "t1", "--json"]]);
  expect(calls.find(args => args[4] === "decide")?.slice(4)).toEqual(["decide", "a1", "7", "resume"]);
  expect(words(draw())).toContain("changed");
  expect(button(draw(), "recovery-resume-a1")).toBeUndefined();
  expect(commands).toEqual([]);
});

test("Ask Resume requires a kept, live terminal with the current enrollment on render and on click", async () => {
  status.invocations = [pending];
  const draw = await open(Recovery);
  for (const invalid of [
    { ...keptTerminal, keep: false },
    { ...keptTerminal, state: "finished" },
    { ...keptTerminal, labels: { "kavex.recovery-enrollment": "replacement" } },
  ]) {
    shownTerminal = invalid;
    expect(button(draw(), "recovery-resume-a1")).toBeUndefined();
    shownTerminal = keptTerminal;
    coreTerminal = invalid;
    await click(draw, "recovery-resume-a1");
    expect(calls.filter(args => args[4] === "decide")).toEqual([]);
    expect(words(draw())).toContain("terminal changed");
  }
  expect(coreReads).toEqual(Array(3).fill(["get", "t1", "--json"]));
});

test("live unconfirmed, unknown, failed and old-core lost states offer only safe actions", async () => {
  const command = { argv: ["pi", "--session", "/sessions/it's mine.jsonl"], cwd: "/my dir", env: { PI_CODING_AGENT_DIR: "/profile dir" }, unsetEnv: ["PI_CODING_AGENT_SESSION_DIR"] };
  status.invocations = [
    { ...pending, phase: "awaiting-capture", needsAttention: true, manualCommand: command },
    { ...pending, terminalId: "t2", enrollmentId: "e2", phase: "unknown", native: false },
    { ...pending, terminalId: "t3", enrollmentId: "e3", phase: "failed", ownerAlive: false, detail: "spawn-failed" },
    { ...pending, terminalId: "t4", enrollmentId: "e4", phase: "active", ownerAlive: false, native: false, recordId: "r1", manualCommand: command, canCopy: true },
    { ...pending, terminalId: "t5", enrollmentId: "e5", phase: "active", automatic: true, recordId: "r2", manualCommand: command },
  ];
  const draw = await open(Recovery);
  for (const text of ["Unconfirmed", "Session unknown", "Resume failed", "Automatic recovery needs setup"]) {
    expect(words(draw())).toContain(text);
  }
  expect(words(draw())).not.toContain("token");
  expect(button(draw(), "recovery-copy-e1")).toBeUndefined();
  expect(button(draw(), "recovery-clear-a1")).toBeUndefined();
  expect(button(draw(), "recovery-copy-e5")).toBeUndefined();
  expect(words(draw())).not.toContain("Retry");
  await click(draw, "recovery-copy-e4");
  expect(clipboard).toEqual(["(cd '/my dir' && env -u PI_CODING_AGENT_SESSION_DIR PI_CODING_AGENT_DIR='/profile dir' 'pi' '--session' '/sessions/it'\\''s mine.jsonl')"]);
});

test("clearing a stalled attempt requires confirmation and never retries the launch", async () => {
  status.unresolvedAttempts = [{ ...pending, phase: "unconfirmed", ownerAlive: false, canResolve: true }];
  const draw = await open(Recovery);
  await click(draw, "recovery-clear-a1");
  expect(words(draw())).toContain("close any surviving agent");
  expect(calls.filter(args => args[4] === "decide")).toEqual([]);
  status.unresolvedAttempts = [];
  await click(draw, "recovery-confirm-clear-a1");
  expect(calls.find(args => args[4] === "decide")?.slice(4)).toEqual(["decide", "a1", "7", "resolve"]);
  expect(commands).toEqual([]);
});

test("blocked and cleared attempts can copy only a validated and unreserved session", async () => {
  const manualCommand = { argv: ["pi", "--session", "/sessions/ep1.jsonl"], cwd: "/project", env: {}, unsetEnv: [] };
  const attempt = { ...pending, phase: "blocked", ownerAlive: false, manualCommand, canCopy: true, recordId: "r1" };
  status.invocations = [
    { ...attempt, enrollmentId: "cutoff", detail: "crash-cutoff" },
    { ...attempt, enrollmentId: "unavailable", detail: "capture-unavailable" },
    { ...attempt, enrollmentId: "cleared", phase: "resolved", detail: "manually-resolved" },
    { ...attempt, enrollmentId: "duplicate", detail: "duplicate-session" },
    { ...attempt, enrollmentId: "live", ownerAlive: true },
    { ...attempt, enrollmentId: "uncertain", canResolve: true },
    { ...attempt, enrollmentId: "reserved", phase: "resolved", canCopy: false },
    { ...attempt, enrollmentId: "no-recipe", manualCommand: null },
    { ...attempt, enrollmentId: "no-record", recordId: null },
    { ...attempt, enrollmentId: "no-permission", canCopy: undefined },
  ];
  const draw = await open(Recovery);
  expect(words(draw())).toContain("Attempt cleared");
  expect(words(draw())).toContain("This exact session is open or has an unresolved recovery attempt.");
  for (const enrollmentId of ["cutoff", "unavailable", "cleared"]) {
    expect(button(draw(), `recovery-copy-${enrollmentId}`)).toBeDefined();
  }
  for (const enrollmentId of ["duplicate", "live", "uncertain", "reserved", "no-recipe", "no-record", "no-permission"]) {
    expect(button(draw(), `recovery-copy-${enrollmentId}`)).toBeUndefined();
  }
  await click(draw, "recovery-copy-cleared");
  expect(calls.find(args => args[4] === "status" && args.length > 6)?.slice(4)).toEqual(["status", "core-one", "t1", "cleared"]);
  expect(clipboard).toEqual(["(cd '/project' && env 'pi' '--session' '/sessions/ep1.jsonl')"]);
  expect(commands).toEqual([]);
});

test("copy rechecks eligibility when a saved session becomes reserved after rendering", async () => {
  const row = { ...pending, phase: "resolved", ownerAlive: false, canCopy: true, recordId: "r1",
    manualCommand: { argv: ["pi", "--session", "/saved.jsonl"], cwd: "/project", env: {}, unsetEnv: [] } };
  status.invocations = [row];
  const draw = await open(Recovery);
  status.invocations = [{ ...row, canCopy: false }];
  await click(draw, "recovery-copy-e1");
  expect(clipboard).toEqual([]);
  expect(button(draw(), "recovery-copy-e1")).toBeUndefined();
  expect(words(draw())).toContain("no longer available to copy");
});

test.skipIf(process.platform !== "win32")("a pasted PowerShell 5.1 command delivers the exact recipe, scopes profile vars and refuses unsafe CMD shim words", () => {
  const root = resolve(".scratch/session-recovery/runtime");
  mkdirSync(root, { recursive: true });
  const fixture = mkdtempSync(join(root, "integration-manual-"));
  try {
    const nodeReply = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8", timeout: 8000 });
    expect(nodeReply.status).toBe(0);
    const node = nodeReply.stdout.trim();
    const runtime = resolve("defaults/mods/session-recovery/runtime.mjs");
    const codex = join(fixture, "codex.exe");
    cpSync(node, codex);
    // The native fake Codex runs a local script named "resume", its real
    // subcommand, so the production helper can verify the whole recipe.
    const receiver = join(fixture, "resume");
    writeFileSync(receiver, "console.log(JSON.stringify({argv:process.argv.slice(2),home:process.env.CODEX_HOME??null,cwd:process.cwd()}))");
    const args = ["--no-daemon", "ab3aef1f-6def-4d63-8a72-d7a0eeb8a28e"];
    const parentHome = join(fixture, "another-profile");
    const psLiteral = (value: string) => `'${value.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&")}'`;
    const pasted = (command: string, launcher: string) => {
      const program = launcher.endsWith(".cmd") ? "pi" : "codex";
      const script = [
        "$ErrorActionPreference = 'Stop'",
        "$ProgressPreference = 'SilentlyContinue'",
        `$env:Path = ${psLiteral(fixture)}`,
        `$fixtureLauncher = Microsoft.PowerShell.Core\\Get-Command -Name ${psLiteral(program)}`,
        `if ($fixtureLauncher.Path -ne ${psLiteral(launcher)}) { throw 'Wrong fixture launcher' }`,
        "Write-Output ('PS=' + $PSVersionTable.PSVersion.ToString())",
        command,
        "$code = $LASTEXITCODE",
        "Write-Output ('parent=' + $env:CODEX_HOME)",
        "exit $code",
      ].join("\n");
      return spawnSync("powershell.exe", ["-NoLogo", "-NoProfile", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
        cwd: root,
        env: { ...process.env, CODEX_HOME: parentHome,
          NAME: "changed", NODE_NO_WARNINGS: "1", KAVEX_RECOVERY_DB: join(fixture, "db", "recovery.sqlite") },
        encoding: "utf8",
        timeout: 12000,
      });
    };
    const exact = copyCommand({
      argv: ["codex", "resume", ...args], cwd: fixture, env: {}, unsetEnv: ["CODEX_HOME"],
    }, true, { node, runtime, agent: "codex" });
    expect(exact).toBeTruthy();
    const received = pasted(exact!, codex);
    expect({ status: received.status, error: received.status === 0 ? "" : received.stdout + received.stderr }).toEqual({ status: 0, error: "" });
    const [ps, payload, restored] = received.stdout.trim().split(/\r?\n/);
    expect(ps).toMatch(/^PS=5\.1\./);
    expect(JSON.parse(payload!)).toEqual({ argv: args, home: null, cwd: fixture });
    expect(restored).toBe(`parent=${parentHome}`);

    const pi = join(fixture, "pi.cmd");
    writeFileSync(pi, '@echo launched>shim-started.txt\r\n@exit /b 0\r\n');
    const saved = join(fixture, "%NAME%", "saved.jsonl");
    mkdirSync(dirname(saved));
    writeFileSync(saved, "{}\n");
    const unsafe = copyCommand({
      argv: ["pi", "--session", saved],
      cwd: fixture, env: {}, unsetEnv: ["PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"],
    }, true, { node, runtime, agent: "pi" });
    expect(unsafe).toBeTruthy();
    const rejected = pasted(unsafe!, pi);
    expect(rejected.status).toBe(1);
    expect(rejected.stdout).toContain("manual-arguments-unrepresentable");
    expect(readdirSync(fixture)).not.toContain("shim-started.txt");
    expect(copyCommand({
      argv: ["pi", "--session", "x".repeat(16_384)], cwd: fixture, env: {}, unsetEnv: [],
    }, true, { node, runtime, agent: "pi" })).toBeNull();
  } finally {
    const owned = relative(root, fixture);
    if (/^integration-manual-[a-zA-Z0-9]+$/.test(owned)) {
      rmSync(fixture, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 });
    }
  }
}, 45_000);

test("the real machine installer stages the bundled files and operates on a scratch database", async () => {
  disk = null;
  const draw = await open(Recovery);
  await click(draw, "recovery-enable");
  const { helper } = await import("../defaults/frame/settings/recovery-machine.js");
  await helper(descriptor, "status", "core-one");
  const query = calls.find(args => args[4] === "status")!;
  const root = resolve(".scratch/session-recovery/runtime");
  mkdirSync(root, { recursive: true });
  const app = mkdtempSync(join(root, "integration-ui-"));
  try {
    const shipped = join(app, "mods", "session-recovery");
    mkdirSync(shipped, { recursive: true });
    const source = join("defaults", "mods", "session-recovery");
    for (const file of readdirSync(source)) {
      cpSync(join(source, file), join(shipped, file));
    }
    const db = join(app, "database", "recovery.sqlite");
    const profileOverlay = join(app, "profile-tui.json");
    const profileText = '{"plugin":["a-personal-plugin"]}';
    writeFileSync(profileOverlay, profileText);
    const options = {
      env: { ...process.env, KAVEX_RECOVERY_DB: db, OPENCODE_TUI_CONFIG: profileOverlay },
      encoding: "utf8" as const, timeout: 8000,
    };
    const first = spawnSync("node", [join(shipped, "stage.cjs"), app, "core-one"], options);
    expect(first.stderr).not.toContain("Error:");
    expect(first.status).toBe(0);
    const saved = JSON.parse(first.stdout);
    expect(saved.status).toMatchObject({ ok: true, policy: { mode: "ask", revision: 0 }, invocations: [] });
    expect(saved.db).toBe(db);
    expect(saved.runtime).toContain(join(app, "recovery-runtimes"));
    expect(JSON.parse(readFileSync(join(dirname(saved.runtime), "capture-opencode.json"), "utf8"))).toEqual({
      plugin: ["./capture-opencode.mjs"],
    });
    expect(readFileSync(profileOverlay, "utf8")).toBe(profileText);
    for (const file of readdirSync(shipped).filter(name => name.startsWith("capture-"))) {
      expect(readFileSync(join(dirname(saved.runtime), file), "utf8")).toBe(readFileSync(join(shipped, file), "utf8"));
    }
    const queryArgs = [query[0]!, query[1]!, saved.db, saved.runtime];
    const call = (...args: string[]) => spawnSync(saved.node, [...queryArgs, ...args], options);
    const selected = call("policy", "core-one", "auto", "0");
    expect(selected.status).toBe(0);
    const read = call("status", "core-one");
    expect(read.status).toBe(0);
    expect(JSON.parse(read.stdout)).toMatchObject({ ok: true, policy: { mode: "auto", revision: 1 } });
    const bin = join(app, "bin");
    mkdirSync(bin);
    const windows = process.platform === "win32";
    const fakeVersion = (name: string, version: string) => {
      const file = join(bin, windows ? `${name}.cmd` : name);
      writeFileSync(file, windows
        ? `@echo off\r\nif not "%~1"=="--version" exit /b 12\r\necho ${version}\r\n`
        : `#!/bin/sh\n[ "$1" = --version ] || exit 12\nprintf "${version}\\n"\n`, { mode: 0o700 });
      return file;
    };
    const probe = (program: string, args: string[] = [], env = options.env) => spawnSync(saved.node, [saved.runtime, "probe", "--", program, ...args], {
      ...options,
      cwd: app,
      env: { ...env, PATH: bin + delimiter + process.env.PATH, KAVEX_RECOVERY_CORE_ID: "core-one" },
    });
    const pi = fakeVersion("pi", "1.7.0");
    expect(JSON.parse(probe(pi, ["transient prompt"]).stdout)).toMatchObject({ ok: true, agent: "pi" });
    expect(JSON.parse(probe(pi, ["--no-session"]).stdout)).toMatchObject({ ok: false });

    const opencode = fakeVersion("opencode", "1.19.6");
    expect(JSON.parse(probe(opencode, [], { ...options.env, OPENCODE_TUI_CONFIG: "" }).stdout)).toMatchObject({ ok: true, agent: "opencode" });
    expect(JSON.parse(probe(opencode).stdout)).toMatchObject({
      ok: false, reason: "The selected OpenCode TUI overlay does not include the installed Kavex capture plugin.",
    });
    expect(readFileSync(profileOverlay, "utf8")).toBe(profileText);

    const codex = fakeVersion("codex", "codex-cli 0.172.0");
    const profile = join(app, "provider-profile");
    mkdirSync(profile);
    expect(JSON.parse(probe(codex, ["--no-daemon"], { ...options.env, CODEX_HOME: profile }).stdout)).toMatchObject({
      ok: false, reason: "The effective Codex profile needs the existing Kavex SessionStart hook.",
    });
    expect(readdirSync(profile)).toEqual([]);
    expect(JSON.parse(call("status", "core-one").stdout).invocations).toEqual([]);
    const again = spawnSync(saved.node, [join(shipped, "stage.cjs"), app, "core-one"], options);
    const { status: currentStatus, ...currentEntry } = JSON.parse(again.stdout);
    const { status: initialStatus, ...initialEntry } = saved;
    expect(currentEntry).toEqual(initialEntry);
    expect(currentStatus).toMatchObject({ ok: true, policy: { mode: "auto", revision: 1 } });
    expect(initialStatus.policy).toMatchObject({ mode: "ask", revision: 0 });
    appendFileSync(join(shipped, "capture-pi.ts"), "\n// A new shipped bundle.\n");
    const updated = spawnSync(saved.node, [join(shipped, "stage.cjs"), app, "core-one"], options);
    expect(updated.status).toBe(0);
    expect(JSON.parse(updated.stdout).runtime).not.toEqual(saved.runtime);
    expect(call("status", "core-one").status).toBe(0);
  } finally {
    const owned = relative(root, app);
    if (/^integration-ui-[a-zA-Z0-9]+$/.test(owned)) rmSync(app, { recursive: true, force: true });
  }
}, 45_000);

test("Resume uses the saved space and tab name even if a different space is active", async () => {
  shownSpaces.push({ id: "origin", machine: null, active: false });
  status.invocations = [{ agent: "codex", phase: "lost", ownerAlive: false, canResume: true, revision: 8,
    terminalId: "t-gone", enrollmentId: "e1", recordId: "r1", manualCommand: { cwd: "/repo" },
    location: { space: "origin", tab: "tb1", where: "Project Alpha / Tests" } }];
  const draw = await open(Recovery);
  await click(draw, "recovery-open-e1");
  expect(commands[0]?.[0]).toBe("tab.new");
  expect(commands[0]?.[1]).toMatchObject({ space: "origin", name: "Tests", folder: "/repo", background: false });
  expect(words(draw())).toContain("Project Alpha / Tests");
});

test("Ask can resume all kept terminals and focuses the first one in its own space", async () => {
  const second = { ...pending, terminalId: "t2", enrollmentId: "e2", attemptId: "a2", agent: "codex" };
  status.invocations = [{ ...pending, agent: "claude" }, second];
  openTerminals = [{ ...keptTerminal, address: "t2", labels: { "kavex.recovery-enrollment": "e2" } } as any];
  shownPanes = [
    { pane: "p1", terminal: "t1", tab: "tb1", program: { shell: false } },
    { pane: "p2", terminal: "t2", tab: "tb2", program: { shell: false } },
  ];
  const draw = await open(Recovery);
  await click(draw, "recovery-resume-all");
  expect(calls.filter(args => args[4] === "decide").map(args => args.slice(5))).toEqual([["a1", "7", "resume"], ["a2", "7", "resume"]]);
  expect(commands).toContainEqual(["pane.focus", { pane: "p1" }]);
});

test("every launcher agent can resume a verified selection from Recovery", async () => {
  const catalog = JSON.parse(readFileSync(new URL("../defaults/programs.json", import.meta.url), "utf8"));
  const agents = Object.keys(catalog.programs).filter(key => catalog.programs[key].run);
  status.invocations = agents.map(agent => ({
    agent, terminalId: "t-" + agent, enrollmentId: agent, phase: "lost", revision: 3,
    ownerAlive: false, recordId: agent, canResume: true, resumeKey: agent,
  }));
  openTerminals = status.invocations.map((row: any) => ({ address: row.terminalId }));
  const draw = await open(Recovery);
  for (const agent of agents) expect(button(draw(), "recovery-open-" + agent)).toBeDefined();
  await click(draw, "recovery-resume-all");
  expect(calls.filter(args => args[4] === "resume-claim").map(args => args[6])).toEqual(agents);
});

test("a missing session reference requires an explicit ID for the displayed enrollment", async () => {
  status.invocations = [{
    agent: "gemini", terminalId: "t8", enrollmentId: "e8", phase: "unknown", ownerAlive: true, revision: 7,
    selectionKind: "id", canResume: false, location: { where: "Atlas / Eight" },
  }];
  const draw = await open(Recovery);
  expect(words(draw())).toContain("Atlas / Eight");
  expect(button(draw(), "recovery-open-e8")).toBeUndefined();
  clipboard.push("gemini --resume latest");
  await click(draw, "recovery-select-e8");
  expect(calls.some(args => args[4] === "select")).toBe(false);
  clipboard.push("12345678-1234-1234-1234-123456789abc");
  await click(draw, "recovery-select-e8");
  expect(calls.find(args => args[4] === "select")?.slice(4)).toEqual(["select", "core-one", "e8", "7", clipboard.at(-1)]);
  expect(commands).toEqual([]);
});

test("a missing space is recreated from its saved name, tab and folder", async () => {
  status.invocations = [{ agent: "copilot", phase: "ended", ownerAlive: false, canResume: true, revision: 2,
    terminalId: "old", enrollmentId: "gone", recordId: "r", manualCommand: { cwd: "/repo" },
    location: { space: "closed", tab: "old-tab", where: "River / Wind" } }];
  const draw = await open(Recovery);
  await click(draw, "recovery-open-gone");
  expect(commands[0]?.[0]).toBe("space.new");
  expect(commands[0]?.[1]).toMatchObject({ machine: null, name: "River", tab: "Wind", folder: "/repo" });
});

test("a missing terminal reuses its surviving tab without closing a sibling shell", async () => {
  const sibling = { pane: "existing", terminal: "t9", tab: "old-tab", program: { shell: true } };
  shownPanes = [sibling];
  status.invocations = [{ agent: "pi", phase: "lost", ownerAlive: false, canResume: true, revision: 2,
    terminalId: "old", enrollmentId: "gone", recordId: "r", manualCommand: { cwd: "/repo" },
    location: { space: "local-space", tab: sibling.tab, where: "River / Wind" } }];
  const draw = await open(Recovery);
  observeResume = () => shownPanes.push({ ...sibling, pane: "another", terminal: "t10" });
  await click(draw, "recovery-open-gone");
  expect(commands.map(([command]) => command)).toEqual(["pane.split"]);
  expect(commands[0]?.[1]).toMatchObject({ pane: sibling.pane });
});
