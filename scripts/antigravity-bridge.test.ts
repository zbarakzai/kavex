import { afterEach, expect, mock, test } from "bun:test";
import { chmodSync, copyFileSync, linkSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";

mock.module("herdr", () => ({ exec() {}, home() {}, readTextFile() {}, window() {}, writeTextFile() {} }));
const { antigravity } = await import("../defaults/mods/agents/antigravity.js");
const { liveReport } = await import("../defaults/mods/agents/antigravity-state.js");
const { HC_PLACES, hcPrograms } = await import("../defaults/mods/agents/machine.js");
const temporary: string[] = [];
afterEach(() => { for (const path of temporary.splice(0)) rmSync(path, { recursive: true, force: true }); });

const state = (changes = {}) => ({
  product: "antigravity", conversation_id: "11111111-2222-4333-8444-555555555555",
  model: { id: "gemini-model", display_name: "Gemini Model" },
  context_window: { total_input_tokens: 88244, total_output_tokens: 61074, context_window_size: 1048576, used_percentage: 14.24,
    current_usage: { input_tokens: 63382, output_tokens: 346, cache_read_input_tokens: 20857 } },
  cost: { total_usd: 0.4213, subagent_usd: 0.05, estimated: true },
  email: "private@example.com", cwd: "/private/project", conversation_title: "Private prompt", quota: { secret: 123 },
  ...changes,
});

function installation(settings: string | null = null, runtime = true, executable = process.execPath) {
  const home = mkdtempSync(join(tmpdir(), "agy space ‘ title-"));
  temporary.push(home);
  const path = home + "/.gemini/antigravity-cli/settings.json";
  const reads: string[] = [];
  const writes: string[] = [];
  const read = async (file: string) => { reads.push(file); return existsSync(file) ? readFileSync(file, "utf8") : null; };
  const write = async (file: string, text: string, expected: string | null) => {
    if (await read(file) !== expected) throw new Error("The file changed while saving.");
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    writes.push(file);
  };
  const files = { home, read, write, keep: async (file: string, text: string) => {
    const before = await read(file);
    if (before !== text) await write(file, text, before);
  } };
  const runs: string[] = [];
  const machine = { on: null, windows: process.platform === "win32", run: async (program: string) => {
    runs.push(program);
    return runtime ? { code: 0, stdout: JSON.stringify(["24.0.0", executable]), stderr: "" } : { code: 127, stdout: "", stderr: "not found" };
  } };
  if (settings !== null) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, settings); }
  return { home, path, files, machine, runs, reads, writes };
}

test("installation preserves settings and the original title command without stacking wrappers", async () => {
  const original = { command: "echo original", enabled: true, type: "command", future: 42 };
  const other = { model: "custom", statusLine: { command: "my-footer" }, title: original };
  const fixture = installation(JSON.stringify(other));
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const installed = JSON.parse(readFileSync(fixture.path, "utf8"));
  expect(installed).toMatchObject({ model: "custom", statusLine: other.statusLine, title: { enabled: true, future: 42 } });
  expect(installed.title.command).not.toBe(original.command);
  const backup = fixture.home + "/.kavex/antigravity/title-original.json";
  expect(JSON.parse(readFileSync(backup, "utf8"))).toEqual(original);
  const writeCount = fixture.writes.length;
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  expect(fixture.writes.length).toBe(writeCount);
  expect(JSON.parse(readFileSync(backup, "utf8"))).toEqual(original);
});

test("upgrading the released Antigravity bridge leaves replaced or removed titles alone", async () => {
  for (const title of [undefined, false, { type: "command", command: "echo new title" }, { command: "../other --kavex-antigravity" }]) {
    const fixture = installation(JSON.stringify({ title, model: "custom" }));
    const before = readFileSync(fixture.path, "utf8");
    expect(await antigravity.install(fixture.files, fixture.machine, { previousSetup: 2 })).toBe(true);
    expect(fixture.writes).toEqual([]);
    expect(fixture.runs).toEqual([]);
    expect(readFileSync(fixture.path, "utf8")).toBe(before);
  }
});

test("upgrading the released Antigravity bridge refreshes only its still referenced payload", async () => {
  const fixture = installation('{"title":{"command":"echo original"}}');
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  const bridge = fixture.home + "/.kavex/antigravity/title.cjs";
  writeFileSync(bridge, "// released version 2 payload");
  const before = readFileSync(fixture.path, "utf8");
  fixture.writes.length = 0;
  fixture.runs.length = 0;
  expect(await antigravity.install(fixture.files, fixture.machine, { previousSetup: 2 })).toBe(true);
  expect(fixture.writes).toEqual([bridge]);
  expect(fixture.runs).toEqual([]);
  expect(readFileSync(fixture.path, "utf8")).toBe(before);
  expect(readFileSync(bridge, "utf8")).toContain("KAVEX_RECOVERY_ANTIGRAVITY_V1");
});

test("upgrading a released Windows quoted title command migrates it to an unquoted cmd path", async () => {
  const fixture = installation('{"title":{"command":"echo original","future":42},"model":"custom"}');
  const legacyLauncher = `${fixture.home}/.kavex/antigravity/title.cmd`;
  const legacyCommand = `"${legacyLauncher}" --kavex-antigravity`;
  writeFileSync(fixture.path, JSON.stringify({ model: "custom", title: { type: "command", command: legacyCommand, future: 42 } }, null, 2) + "\n");
  const bridge = fixture.home + "/.kavex/antigravity/title.cjs";
  mkdirSync(dirname(bridge), { recursive: true });
  writeFileSync(bridge, "// released version 3 payload");
  fixture.writes.length = 0;
  fixture.runs.length = 0;
  const winMachine = { ...fixture.machine, windows: true };
  expect(await antigravity.install(fixture.files, winMachine, { previousSetup: 3 })).toBe(true);
  expect(fixture.runs).toEqual([]);
  expect(fixture.writes).toContain(bridge);
  expect(fixture.writes).toContain(fixture.path);
  const migrated = JSON.parse(readFileSync(fixture.path, "utf8"));
  expect(migrated).toMatchObject({ model: "custom", title: { type: "command", future: 42 } });
  expect(migrated.title.command).not.toContain('"');
  expect(migrated.title.command).toEndWith(" --kavex-antigravity");
  expect(migrated.title.command).toContain("\\.kavex\\antigravity\\title.cmd");
  expect(readFileSync(bridge, "utf8")).toContain("KAVEX_RECOVERY_ANTIGRAVITY_V1");
});

test("unreadable or disabled title settings are left untouched, and the row says why", async () => {
  const why: [string, RegExp][] = [
    ["{broken", /can't read/], ["null", /can't read/], ["[]", /can't read/],
    ['{"title":false}', /\/title on/], ['{"title":{"enabled":false}}', /\/title on/],
    ['{"title":"custom"}', /isn't a command/], ['{"title":{"type":"future"}}', /isn't a command/], ['{"title":{"command":7}}', /isn't a command/],
  ];
  for (const [text, says] of why) {
    const fixture = installation(text);
    expect(await antigravity.install?.(fixture.files, fixture.machine)).toMatch(says);
    expect(readFileSync(fixture.path, "utf8")).toBe(text);
    expect(fixture.writes).toEqual([]);
  }
});

test("a Windows home whose path cmd would expand is left alone and says so, while other systems set up", async () => {
  const touched: string[] = [];
  const files = (home: string) => ({ home, read: async () => null, write: async (file: string) => { touched.push(file); }, keep: async (file: string) => { touched.push(file); } });
  const machine = (windows: boolean) => ({ windows, run: async () => ({ code: 0, stdout: JSON.stringify(["24.0.0", windows ? "C:\\node\\node.exe" : "/usr/bin/node"]), stderr: "" }) });
  expect(await antigravity.install(files("C:/Users/100%!"), machine(true))).toMatch(/%, ! or "/);
  expect(touched).toEqual([]);
  expect(await antigravity.install(files("/home/100%!"), machine(false))).toBe(true);
  expect(touched.length).toBeGreaterThan(0);
});

test("a machine without Node or Bun keeps its settings and gets no broken bridge", async () => {
  const fixture = installation('{"model":"personal"}', false);
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toMatch(/Node\.js 18\+ or Bun/);
  expect(fixture.runs).toContain(process.platform === "win32" ? "node.exe" : "node");
  expect(fixture.runs).toContain(process.platform === "win32" ? "bun.exe" : "bun");
  expect(fixture.writes).toEqual([]);
});

test("the live payload keeps only documented numbers and never invents cached or current-context tokens", () => {
  expect(liveReport(state(), "t1")).toEqual({
    session: "11111111-2222-4333-8444-555555555555", terminal: "t1", model: "Gemini Model",
    percent: 14.24, total: 1048576, input: 88244, output: 61074, cost: 0.4213, estimated: true,
  });
  expect(liveReport(state({ context_window: { ...state().context_window, used_percentage: 41.36457443237305 } }), "t1")?.percent).toBe(41.36);
  expect(liveReport(state({ context_window: { current_usage: null, total_input_tokens: 0, total_output_tokens: 0, used_percentage: 0 } }), "t1")).toMatchObject({
    input: undefined, output: undefined, percent: undefined, cost: undefined,
  });
});

// Only the hc boundary is replaced. The installed script, JSON stdin, title command and
// platform shell all run in real child processes, with no connection to a person's core.
function callback(fixture: ReturnType<typeof installation>, payload: unknown, terminal: string | null, configured = false, cwd?: string, path = process.env.PATH, recovery: NodeJS.ProcessEnv = {}) {
  const trace = join(fixture.home, "hc.json");
  const preload = join(fixture.home, "hc-fixture.cjs");
  writeFileSync(preload, `const cp = require('node:child_process'); const real = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (args?.[0] === 'label') { require('node:fs').writeFileSync(${JSON.stringify(trace)}, JSON.stringify(args)); return { status: 0 }; }
  return real(program, args, options);
};`);
  const script = fixture.home + "/.kavex/antigravity/title.cjs";
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixture.home, USERPROFILE: fixture.home, HC_TERMINAL_ID: terminal ?? "", NODE_OPTIONS: "--require " + JSON.stringify(preload) };
  for (const key of Object.keys(env)) if (key.toUpperCase() === "PATH" || /^KAVEX_RECOVERY_/i.test(key)) delete env[key];
  env.PATH = path;
  Object.assign(env, recovery);
  // Bun does not implement NODE_OPTIONS --require, so explicitly preload for both runtimes.
  const command = JSON.parse(readFileSync(fixture.path, "utf8")).title.command;
  const reply = configured
    ? spawnSync(command, { shell: true, cwd, env, input: JSON.stringify(payload), encoding: "utf8", windowsHide: true })
    : spawnSync(process.execPath, ["--require", preload, script], { env, input: JSON.stringify(payload), encoding: "utf8", windowsHide: true });
  expect(reply.status).toBe(0);
  expect(reply.stderr).toBe("");
  return { stdout: reply.stdout, labels: existsSync(trace) ? JSON.parse(readFileSync(trace, "utf8")) : [] };
}

test("the installed bridge forwards title stdin and output while reporting a sanitized terminal label", async () => {
  const fixture = installation();
  const titleScript = join(fixture.home, "original.cjs");
  writeFileSync(titleScript, "const s=JSON.parse(require('node:fs').readFileSync(0,'utf8')); process.stdout.write('Own title: ' + s.model.display_name);");
  const command = process.platform === "win32" ? `\"${process.execPath}\" \"${titleScript}\"` : `'${process.execPath}' '${titleScript}'`;
  mkdirSync(dirname(fixture.path), { recursive: true });
  writeFileSync(fixture.path, JSON.stringify({ title: { command } }));
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const result = callback(fixture, state(), "t9");
  expect(result.stdout).toBe("Own title: Gemini Model");
  expect(result.labels.slice(0, 2)).toEqual(["label", "t9"]);
  const label = result.labels[2];
  expect(label).not.toMatch(/private|quota|current_usage|transcript/);
  const located = antigravity.locate({ term: { address: "remote/t9" }, label: label.slice("kavex.session=".length) });
  expect(located?.result).toMatchObject({ context: { percent: 14.24 }, cost: 0.4213 });
});

test("outside Kavex the title still works but the bridge never contacts hc", async () => {
  const fixture = installation('{"title":{"command":"echo Existing title"}}');
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const result = callback(fixture, state(), null);
  expect(result.stdout.trim()).toBe("Existing title");
  expect(result.labels).toEqual([]);
});

test("managed identity delivery is separate from the title and usage label", async () => {
  const fixture = installation('{"title":{"command":"echo Existing title"}}');
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const trace = join(fixture.home, "recovery.json");
  const release = join(fixture.home, "release");
  writeFileSync(join(fixture.home, "capture-more-report.mjs"), `
import { existsSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
for (let i = 0; i < 150 && !existsSync(${JSON.stringify(release)}); i++) await delay(20);
if (existsSync(${JSON.stringify(release)})) writeFileSync(${JSON.stringify(trace)}, JSON.stringify(process.argv.slice(2)));
`);
  const payload = state({ cwd: fixture.home });
  const result = callback(fixture, payload, "t1", false, undefined, undefined, {
    KAVEX_RECOVERY_REPORT_TOKEN: "a".repeat(64),
    KAVEX_RECOVERY_NODE: process.execPath,
    KAVEX_RECOVERY_RUNTIME: join(fixture.home, "runtime.mjs"),
  });
  expect(result.stdout.trim()).toBe("Existing title");
  expect(result.labels.slice(0, 2)).toEqual(["label", "t1"]);
  expect(existsSync(trace)).toBe(false);
  writeFileSync(release, "");
  for (let i = 0; i < 100 && !existsSync(trace); i++) await Bun.sleep(25);
  const [agent, identity] = JSON.parse(readFileSync(trace, "utf8"));
  expect(agent).toBe("antigravity");
  expect(JSON.parse(identity)).toEqual({ product: "antigravity", cwd: fixture.home, conversation_id: payload.conversation_id });
});

test.skipIf(!Bun.which("node"))("the configured command works through the real platform shell and Node.js", async () => {
  const fixture = installation('{"title":{"command":"echo User title"}}', true, Bun.which("node")!);
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const result = callback(fixture, state(), "t3", true);
  expect(result.stdout.trim()).toBe("User title");
  expect(result.labels.slice(0, 2)).toEqual(["label", "t3"]);
});

test.skipIf(process.platform !== "win32" || !Bun.which("node"))("Windows title.command runs when invoked as cmd /c <arg> like Go os/exec, including spaces and cmd metacharacters", async () => {
  const fixture = installation('{"title":{"command":"echo Go cmd title"}}', true, Bun.which("node")!);
  const trickyHome = join(fixture.home, "a b & (c) 'd' ,e;f=g ^h");
  mkdirSync(join(trickyHome, ".gemini", "antigravity-cli"), { recursive: true });
  const trickyPath = join(trickyHome, ".gemini", "antigravity-cli", "settings.json");
  writeFileSync(trickyPath, '{"title":{"command":"echo Go cmd title"}}');
  const files = { ...fixture.files, home: trickyHome };
  expect(await antigravity.install(files, fixture.machine)).toBe(true);
  const command = JSON.parse(readFileSync(trickyPath, "utf8")).title.command;
  expect(command).not.toContain('"');
  // Reproduces Go exec.Command("cmd", "/c", command), which escapes any double quotes as \" on Windows.
  const trace = join(trickyHome, "hc.json");
  const preload = join(trickyHome, "hc-fixture.cjs");
  writeFileSync(preload, `const cp = require('node:child_process'); const real = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (args?.[0] === 'label') { require('node:fs').writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ args, timeout: options?.timeout })); return { status: 0 }; }
  return real(program, args, options);
};`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: trickyHome, USERPROFILE: trickyHome, HC_TERMINAL_ID: "t7", NODE_OPTIONS: "--require " + JSON.stringify(preload) };
  const reply = spawnSync("cmd.exe", ["/c", command], { env, input: JSON.stringify(state()), encoding: "utf8", windowsHide: true });
  expect(reply.status).toBe(0);
  expect(reply.stderr).toBe("");
  expect(reply.stdout.trim()).toBe("Go cmd title");
  const recorded = JSON.parse(readFileSync(trace, "utf8"));
  expect(recorded.args.slice(0, 2)).toEqual(["label", "t7"]);
  expect(recorded.timeout).toBeGreaterThanOrEqual(3000);
});

test("the bridge gives hc label the remaining time budget when the title command finishes quickly", async () => {
  const fixture = installation();
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  const trace = join(fixture.home, "hc-timeout.json");
  const preload = join(fixture.home, "hc-timeout-preload.cjs");
  writeFileSync(preload, `const cp = require('node:child_process'); const real = cp.spawnSync;
cp.spawnSync = (program, args, options) => {
  if (args?.[0] === 'label') { require('node:fs').writeFileSync(${JSON.stringify(trace)}, JSON.stringify({ timeout: options?.timeout })); return { status: 0 }; }
  return real(program, args, options);
};`);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixture.home, USERPROFILE: fixture.home, HC_TERMINAL_ID: "t5" };
  const script = fixture.home + "/.kavex/antigravity/title.cjs";
  const reply = spawnSync(Bun.which("node") ?? process.execPath, ["--require", preload, script], { env, input: JSON.stringify(state()), encoding: "utf8", windowsHide: true });
  expect(reply.status).toBe(0);
  const recorded = JSON.parse(readFileSync(trace, "utf8"));
  expect(recorded.timeout).toBeGreaterThanOrEqual(3000);
  expect(recorded.timeout).toBeLessThanOrEqual(4500);
});

test("a callback before the next conversation exists clears the previous session label", async () => {
  const fixture = installation();
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const result = callback(fixture, state({ conversation_id: "" }), "t1");
  expect(antigravity.locate({ term: { address: "t1" }, label: result.labels[2].slice("kavex.session=".length) })).toEqual({
    id: null, result: { state: "empty", say: "No usage yet" },
  });
});

test("a payload without session identity leaves the terminal's current label alone", async () => {
  const fixture = installation();
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  expect(callback(fixture, state({ conversation_id: undefined }), "t1").labels).toEqual([]);
});

test("settings changed during installation are never replaced", async () => {
  const fixture = installation('{"model":"before"}');
  const write = fixture.files.write;
  fixture.files.write = async (path, text, expected) => {
    if (path === fixture.path) writeFileSync(path, '{"model":"edited by user"}');
    await write(path, text, expected);
  };
  await expect(antigravity.install(fixture.files, fixture.machine)).rejects.toThrow("changed");
  expect(readFileSync(fixture.path, "utf8")).toBe('{"model":"edited by user"}');
});

test("an existing title command beginning with tilde retains its arguments", async () => {
  const fixture = installation('{"title":{"command":"~/.title.cmd kept"}}');
  const script = join(fixture.home, ".title.cmd");
  writeFileSync(script, process.platform === "win32" ? "@echo off\r\n@echo Title argument: %~1\r\n" : '#!/bin/sh\nprintf "Title argument: %s\\n" "$1"\n');
  chmodSync(script, 0o755);
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  expect(callback(fixture, state(), "t1").stdout.trim()).toBe("Title argument: kept");
});

test("tilde expansion preserves adjacent shell operators in an existing title command", async () => {
  const fixture = installation('{"title":{"command":"~/.title.cmd&echo Second"}}');
  const script = join(fixture.home, ".title.cmd");
  writeFileSync(script, process.platform === "win32" ? "@echo off\r\n@echo First\r\n" : '#!/bin/sh\nprintf "First\\n"\n');
  chmodSync(script, 0o755);
  expect(await antigravity.install?.(fixture.files, fixture.machine)).toBe(true);
  const words = callback(fixture, state(), "t1").stdout.trim().split(/\s+/).sort();
  expect(words).toEqual(["First", "Second"]);
});

test.skipIf(!Bun.which("node"))("runtime upgrades do not leave the bridge pointing at an old binary", async () => {
  const fixture = installation('{"title":{"command":"echo Active runtime"}}');
  const removed = join(fixture.home, process.platform === "win32" ? "removed-node.exe" : "removed-node");
  fixture.machine.run = async () => ({ code: 0, stdout: JSON.stringify(["24.0.0", removed]), stderr: "" });
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  expect(callback(fixture, state(), "t1", true).stdout.trim()).toBe("Active runtime");
});

test.skipIf(process.platform !== "win32" || !Bun.which("node"))("a workspace runtime cannot shadow the verified Windows PATH runtime", async () => {
  const fixture = installation('{"title":{"command":"echo Trusted runtime"}}', true, Bun.which("node")!);
  const project = join(fixture.home, "project");
  mkdirSync(project);
  writeFileSync(join(project, "node.exe"), "not a runtime");
  writeFileSync(join(project, "node.cmd"), "@echo Unsafe runtime\r\n");
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  expect(callback(fixture, state(), "t1", true, project).stdout.trim()).toBe("Trusted runtime");
});

test.skipIf(process.platform !== "win32" || !Bun.which("node"))("an accepted Windows runtime shim also works when no native runtime is in PATH", async () => {
  const fixture = installation('{"title":{"command":"echo Shim runtime"}}');
  const bin = join(fixture.home, "shim-bin");
  mkdirSync(bin);
  const node = Bun.which("node")!;
  writeFileSync(join(bin, "node.cmd"), `@echo off\r\n\"${node}\" %*\r\n`);
  fixture.machine.run = async (program) => program === "node" || program === "node.cmd"
    ? { code: 0, stdout: JSON.stringify(["24.0.0", node]), stderr: "" }
    : { code: 127, stdout: "", stderr: "" };
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  expect(callback(fixture, state(), "t1", true, fixture.home, bin).stdout.trim()).toBe("Shim runtime");
});

// A folder for PATH with no Node.js or Bun in it. agy runs its command through `sh`, so Unix keeps that.
function withoutRuntime(fixture: ReturnType<typeof installation>) {
  const bin = join(fixture.home, "bin without runtime");
  mkdirSync(bin);
  if (process.platform !== "win32") symlinkSync("/bin/sh", join(bin, "sh"));
  return bin;
}

test("the person's title command still runs when Node.js and Bun have left PATH", async () => {
  const fixture = installation('{"title":{"command":"echo One&echo Two"}}');
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  const words = callback(fixture, state(), "t1", true, fixture.home, withoutRuntime(fixture)).stdout.split(/\s+/).filter(Boolean).sort();
  expect(words).toEqual(["One", "Two"]);
});

test("without a title command of its own, agy's title reads agy rather than nothing", async () => {
  for (const settings of [null, '{"title":true}', '{"title":{"enabled":true}}']) {
    const fixture = installation(settings);
    expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
    expect(callback(fixture, state(), "t1").stdout.trim()).toBe("agy");
    expect(callback(fixture, state(), "t1", true, fixture.home, withoutRuntime(fixture)).stdout.trim()).toBe("agy");
  }
});

test("a title command that takes over three seconds still sets the title", async () => {
  const fixture = installation();
  const slow = join(fixture.home, "slow.cjs");
  writeFileSync(slow, "setTimeout(() => process.stdout.write('Slow title'), 3300);");
  const command = process.platform === "win32" ? `"${process.execPath}" "${slow}"` : `'${process.execPath}' '${slow}'`;
  mkdirSync(dirname(fixture.path), { recursive: true });
  writeFileSync(fixture.path, JSON.stringify({ title: { command } }));
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  expect(callback(fixture, state(), "t1").stdout).toBe("Slow title");
}, 15000);

// A folder as input can't be read: whatever stops the read, the person's title still runs. Only a
// Unix shell can hand a program a folder as its input.
test.skipIf(process.platform === "win32")("an unreadable input still runs the person's title command", async () => {
  const fixture = installation('{"title":{"command":"echo Still titled"}}');
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  const script = fixture.home + "/.kavex/antigravity/title.cjs";
  const reply = spawnSync("/bin/sh", ["-c", 'exec "$0" "$1" < "$2"', process.execPath, script, fixture.home], { env: { ...process.env, HC_TERMINAL_ID: "" }, encoding: "utf8" });
  expect(reply.stdout.trim()).toBe("Still titled");
});

test("hc is looked for only in places that belong to that system", () => {
  const windows = hcPrograms(HC_PLACES, true, "C:/Users/a", "C:/Users/a/AppData/Local");
  expect(windows[0]).toBe("hc");
  expect(windows).toContain("C:/Users/a/AppData/Local/Programs/herdr-core/hc.exe");
  expect(windows).toContain("C:/Users/a/.cargo/bin/hc.exe");
  expect(windows.filter((path: string) => path.startsWith("/"))).toEqual([]);
  expect(hcPrograms(HC_PLACES, false, "/home/a", undefined)).toEqual(["hc", ...HC_PLACES.map((path: string) => path.replace(/^~/, "/home/a"))]);
});

// Nothing is replaced here: the bridge looks for hc for real, with PATH, the app folder and home
// empty, from a project that holds a program named hc. Windows looks in the current folder first
// unless NoDefaultCurrentDirectoryInExePath is set, which a person's terminal usually doesn't.
test.skipIf(process.platform !== "win32" || !Bun.which("node"))("a program named hc in the project folder never runs", async () => {
  const fixture = installation('{"title":{"command":"echo Title"}}');
  expect(await antigravity.install(fixture.files, fixture.machine)).toBe(true);
  const project = join(fixture.home, "project");
  mkdirSync(project);
  const node = realpathSync(Bun.which("node")!);
  try { linkSync(node, join(project, "hc.exe")); } catch { copyFileSync(node, join(project, "hc.exe")); }
  const ran = join(fixture.home, "planted hc ran");
  writeFileSync(join(project, "label"), `require("node:fs").writeFileSync(${JSON.stringify(ran)}, "")`);
  const empty = join(fixture.home, "empty");
  mkdirSync(empty);
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: fixture.home, USERPROFILE: fixture.home, LOCALAPPDATA: fixture.home, HC_TERMINAL_ID: "t1" };
  for (const key of Object.keys(env)) if (["PATH", "NODEFAULTCURRENTDIRECTORYINEXEPATH"].includes(key.toUpperCase())) delete env[key];
  env.PATH = empty;
  const reply = spawnSync(node, [fixture.home + "/.kavex/antigravity/title.cjs"], { cwd: project, env, input: JSON.stringify(state()), encoding: "utf8", windowsHide: true });
  expect(reply.stdout.trim()).toBe("Title");
  expect(existsSync(ran)).toBe(false);
});
