// Benchmark the mod-owned fallback, not the app's in-process systemSnapshot API.
// Run on the target OS: bun scripts/system-monitor-bench.ts [--check]
import { readSnapshot } from "../defaults/mods/system-monitor/collect.js";
import { measure } from "../defaults/mods/system-monitor/measure.js";
import { resolve } from "node:path";

const platform = { win32: "windows", linux: "linux", darwin: "macos" }[process.platform];
if (!platform) throw new Error("Unsupported platform");
const exec = async (file: string, args: string[]) => {
  const child = Bun.spawn([file, ...args], { stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
  if (code) throw new Error(stderr || `Collector exited ${code}`);
  return { code, stdout, stderr };
};
let previous = null;
const times: number[] = [];
// Report first-use setup separately: it can compile a missing Windows helper.
for (let i = 0; i < 4; i++) {
  const start = performance.now();
  const snapshot = await readSnapshot(platform, exec, undefined, resolve(".scratch/system-monitor-bench/cache"));
  const collected = performance.now();
  // Real process tree, with every process represented as an agent to stress attribution.
  const records = snapshot.processes.map((p: any) => ({
    address: `t${p.pid}`, pid: p.pid, state: "live", program: { agent: true },
  }));
  const reading = measure(previous, snapshot, records);
  const measured = performance.now();
  if (i > 0) times.push(collected - start);
  console.log(JSON.stringify({ sample: i === 0 ? "startup" : i, collectMs: Math.round(collected - start),
    measureMs: +(measured - collected).toFixed(2), processes: snapshot.processes.length,
    cpu: reading.cpu, memory: reading.memory?.percent, appPidCorrect: snapshot.appPid === process.pid }));
  previous = snapshot;
  await Bun.sleep(250);
}
if (process.argv.includes("--check") && Math.max(...times) >= 2000)
  throw new Error(`Collection exceeds the panel's 2000ms refresh interval: ${times.map(Math.round).join(", ")}ms`);
