import { expect, test } from "bun:test";
import { parseLinux, parseMac, parseWindows, readSnapshot } from "../defaults/mods/system-monitor/collect.js";
import { measure } from "../defaults/mods/system-monitor/measure.js";
import { mkdtempSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const app = { pid: 10, parent: 1, start: 1, cpu: 200, memory: 80 };
const shell = { pid: 20, parent: 1, start: 2, cpu: 300, memory: 20 };
const agent = { pid: 21, parent: 20, start: 3, cpu: 400, memory: 120 };
const helper = { pid: 22, parent: 21, start: 4, cpu: 500, memory: 40 };
const unrelated = { pid: 90, parent: 1, start: 5, cpu: 600, memory: 400 };
const records = [
  { address: "t1", pid: 20, state: "live", program: { agent: true, name: "Codex" } },
  { address: "t2", pid: 22, state: "live", report: { app: "claude-code" } },
  { address: "remote/t3", pid: 90, state: "live", program: { agent: true } },
  { address: "t4", pid: 90, state: "finished", program: { agent: true } },
];
function snapshot(rows: typeof app[], time: number, busy: number) {
  return { appPid: 10, processes: rows, capacity: time, cpu: { total: time, busy },
    memory: { total: 1000, available: 250 }, cores: 8 };
}

test("host and process CPU share an all-core scale; nested agent processes count once", () => {
  const before = snapshot([app, shell, agent, helper, unrelated], 1000, 500);
  const after = snapshot([
    { ...app, cpu: 240 }, { ...shell, cpu: 320 }, { ...agent, cpu: 460 },
    { ...helper, cpu: 520 }, { ...unrelated, cpu: 900 },
  ], 1400, 700);
  expect(measure(before, after, records)).toMatchObject({
    memory: { total: 1000, used: 750, available: 250, percent: 75 },
    cpu: 50, cores: 8,
    desktop: { memory: 80, cpu: 10 },
    agents: { memory: 180, cpu: 25 },
    sessions: [
      { address: "t1", name: "Codex", memory: 140, cpu: 20 },
      { address: "t2", name: "claude-code", memory: 40, cpu: 5 },
    ],
  });
});

test("initial and reused PID readings do not invent process CPU", () => {
  const before = snapshot([app, shell, agent], 1000, 500);
  const after = snapshot([app, shell, { ...agent, start: 30, cpu: 800 }], 1400, 700);
  expect(measure(null, before, records)).toMatchObject({ cpu: null, desktop: { memory: 80, cpu: null } });
  expect(measure(before, after, records).sessions[0]).toMatchObject({ memory: 140, cpu: 0 });
  expect(measure(before, after, records).sessions[1]).toMatchObject({ memory: null, cpu: null });
});

test("a recycled live terminal PID stays unavailable until the core reports a new owner", () => {
  const bindings = new Map();
  const first = snapshot([app, shell, agent], 1000, 500);
  const recycled = snapshot([app, { ...shell, start: 30 }, { ...agent, start: 31 }], 1400, 700);
  const terminal = { ...records[0], created_ms: 100 };
  expect(measure(null, first, [terminal], bindings).agents.memory).toBe(140);
  expect(measure(first, recycled, [terminal], bindings).agents.memory).toBeNull();
  expect(measure(recycled, recycled, [terminal], bindings).agents.memory).toBeNull();
  expect(measure(recycled, recycled, [{ ...terminal, created_ms: 200 }], bindings).agents.memory).toBe(140);
});

test("Linux uses MemAvailable and ignores guest ticks already included in user time", () => {
  const stat = "20 (not ) a delimiter) S 1 0 0 0 0 0 0 0 0 0 10 20 0 0 0 0 0 0 123 0 42";
  expect(parseLinux(`10 4096 8
cpu 40 1 10 100 9 2 2 6 7 1
MemTotal: 16000 kB
MemFree: 100 kB
MemAvailable: 6300 kB
--
${stat}
`)).toMatchObject({
    appPid: 10, cores: 8, capacity: 170, cpu: { total: 170, busy: 61 },
    memory: { total: 16384000, available: 6451200 },
    processes: [{ pid: 20, parent: 1, cpu: 30, start: 123, memory: 172032 }],
  });
});

test("macOS reads kernel CPU ticks and converts BSD process time", () => {
  expect(parseMac(`10 16384000 8
cpu-ticks ${Buffer.from(Uint32Array.of(40, 20, 100, 5).buffer).toString("base64")}
Mach Virtual Memory Statistics: (page size of 4096 bytes)
Pages wired down: 400.
Pages purgeable: 100.
Anonymous pages: 700.
Pages occupied by compressor: 250.
--
 10 1 250 1:02.34 Sun Nov 22 21:45:01 2026
`, 1000)).toMatchObject({
    appPid: 10, cores: 8, capacity: 8000, cpu: { total: 165, busy: 65 },
    memory: { total: 16384000, available: 11264000 },
    processes: [{ pid: 10, parent: 1, cpu: 62340, memory: 256000 }],
  });
  expect(parseMac("10 16384000 8\n 51 49 0\n 20 19 61\n", 1000).cpu).toEqual({ percent: 39 });
});

test("Windows reads raw CPU and working-set counters without rounding", () => {
  expect(parseWindows(JSON.stringify({
    appPid: 10, cores: 8, total: 8192, available: 1255, clock: 2000, processClock: 2100, idle: 1500,
    processes: [{ pid: 10, parent: 1, start: "2026-11-22T21:45:01Z", cpu: 45, memory: 64 }],
  }))).toMatchObject({
    appPid: 10, cores: 8, capacity: 16800, cpu: { total: 2000, busy: 500 },
    memory: { total: 8192, available: 1255 },
    processes: [{ pid: 10, parent: 1, cpu: 45, memory: 64 }],
  });
});

test("readSnapshot prefers the native collector without launching or compiling a helper", async () => {
  const nativeSnap = snapshot([app], 1000, 400);
  const neverExec = async () => { throw new Error("exec should not be called"); };
  expect(await readSnapshot("windows", neverExec, async () => nativeSnap)).toBe(nativeSnap);
  expect(await readSnapshot("windows", neverExec, async () => nativeSnap, "unused-cache")).toBe(nativeSnap);
});

test("missing or failing native collection falls back to the cached helper, never WMI", async () => {
  const calls: string[] = [];
  const winExec = async (cmd: string) => {
    calls.push(cmd);
    return {
      code: 0,
      stdout: JSON.stringify({
        appPid: 10, cores: 4, total: 8192, available: 2048, clock: 1000, processClock: 1000, idle: 600,
        processes: [{ pid: 10, parent: 1, start: 1, cpu: 50, memory: 128 }],
      }),
    };
  };
  const fromNull = await readSnapshot("windows", winExec, async () => null, "cache");
  expect(fromNull.appPid).toBe(10);
  const fromError = await readSnapshot("windows", winExec, async () => { throw new Error("native failed"); }, "cache");
  expect(fromError.appPid).toBe(10);
  const fromAbsent = await readSnapshot("windows", winExec, undefined, "cache");
  expect(fromAbsent.appPid).toBe(10);
  expect(calls).toHaveLength(3);
  expect(calls.every(cmd => cmd.startsWith("cache/probe-") && cmd.endsWith(".exe"))).toBe(true);
});

const native = { linux: "linux", darwin: "macos", win32: "windows" }[process.platform];
test.skipIf(!native)("the fallback collector identifies its app parent and returns live host readings", async () => {
  const commands: string[] = [];
  const exec = async (file: string, args: string[]) => {
    commands.push(file);
    const child = Bun.spawn([file, ...args], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    if (code) throw new Error(stderr || `Collector exited ${code}`);
    return { code, stdout, stderr };
  };
  // Exercise spaces, apostrophes and non-ASCII in a real user's app-home path.
  const cache = mkdtempSync(join(tmpdir(), "kavex monitor '\u2018\u2019\u201a\u201b test-\u00e9-"));
  try {
    const before = await readSnapshot(native, exec, undefined, cache);
    await Bun.sleep(110);
    commands.length = 0;
    const after = await readSnapshot(native, exec, undefined, cache);
    const current = measure(before, after, []);
    if (native === "macos") expect(before.cpu).toMatchObject({ total: expect.any(Number), busy: expect.any(Number) });
    expect(before.appPid).toBe(process.pid);
    expect(after.appPid).toBe(process.pid);
    expect(after.cores).toBeGreaterThan(0);
    expect(current.memory.used).toBeGreaterThan(0);
    expect(current.cpu).toBeGreaterThanOrEqual(0);
    expect(current.cpu).toBeLessThanOrEqual(100);
    expect(current.desktop.memory).toBeGreaterThan(0);
    expect(current.desktop.cpu).toBeGreaterThanOrEqual(0);
    if (native === "windows") {
      expect(commands).toHaveLength(1);
      expect(commands[0]).toEndWith(".exe");
      expect(readdirSync(cache)).toHaveLength(1);
      // Deleting a disposable cache must recover without restarting the app.
      unlinkSync(commands[0]);
      expect((await readSnapshot(native, exec, undefined, cache)).appPid).toBe(process.pid);
    }
  } finally { rmSync(cache, { recursive: true, force: true }); }
}, 20000);

test.skipIf(native !== "windows")("native Windows counters attribute CPU and resident memory to a busy agent", async () => {
  const cache = mkdtempSync(join(tmpdir(), "kavex-monitor-cpu-"));
  const worker = Bun.spawn([process.execPath, "-e", `
    const memory = new Uint8Array(32 * 1024 * 1024); memory.fill(123);
    console.log('ready');
    for (;;) { for (let i = 0; i < memory.length; i += 4096) memory[i]++; }
  `], { stdout: "pipe", stderr: "pipe" });
  const exec = async (file: string, args: string[]) => {
    const child = Bun.spawn([file, ...args], { stdout: "pipe", stderr: "pipe" });
    const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    if (code) throw new Error(stderr);
    return { code, stdout, stderr };
  };
  try {
    const reader = worker.stdout.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain("ready");
    reader.releaseLock();
    const before = await readSnapshot(native, exec, undefined, cache);
    await Bun.sleep(500);
    const after = await readSnapshot(native, exec, undefined, cache);
    const result = measure(before, after, [{ address: "t1", pid: worker.pid,
      state: "live", program: { agent: true, name: "Busy test agent" } }]);
    const row = result.sessions[0];
    expect(row.memory).toBeGreaterThan(32 * 1024 * 1024);
    expect(row.cpu).toBeGreaterThan(0);
    // One busy thread cannot consume more than one logical core (allow sampling skew).
    expect(row.cpu).toBeLessThan(150 / after.cores);
    expect(result.agents).toMatchObject({ cpu: row.cpu, memory: row.memory });
    const own = after.processes.find((p: any) => p.pid === worker.pid)!;
    expect(own.parent).toBe(process.pid);
    expect(own.start).toBe(before.processes.find((p: any) => p.pid === worker.pid)!.start);
  } finally {
    worker.kill();
    await worker.exited;
    rmSync(cache, { recursive: true, force: true });
  }
}, 20000);
