import { appHome, exec, hc, home, readTextFile, run, spaces, window, writeTextFile } from "herdr";
import { hostPath } from "./recovery-shared.js";

const ownerId = /^[a-zA-Z0-9_.:-]{1,200}$/;
// Node reports these paths itself. Like the app's launch seam, accept any absolute form.
const absolute = (value) => hostPath(value, { windows: window()?.platform === "windows", device: true });
const file = () => `${appHome()}/recovery-machines.json`;

// Identical files share an immutable bundle. A core replay can still use its
// original helper after Kavex replaces the shipped mod on a later start.
const install = String.raw`
const fs = require("node:fs");
const p = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error("Node.js 22.13 or later is required");
const { DatabaseSync } = require("node:sqlite");
new DatabaseSync(":memory:").close();
const [app, coreId, savedDb] = process.argv.slice(1);
const dir = p.join(app, "mods", "session-recovery");
const captureAssets = fs.readdirSync(dir).filter(name => /^capture-[a-z-]+\.(?:mjs|js|ts|json)$/.test(name)).sort();
const assets = Object.fromEntries(["runtime.mjs", "entry.mjs", "owner-lifetime.mjs", "shared.js", "adapters.js", "capture.js", ...captureAssets]
  .map(name => [name, fs.readFileSync(p.join(dir, name), "utf8")]));
for (const required of ["capture-pi.ts", "capture-claude.mjs"]) {
  if (!Object.hasOwn(assets, required)) throw new Error("Missing recovery capture asset");
}
// This overlay is selected only for an individual managed OpenCode launch.
// A profile's own TUI configuration is left to the capture planner.
if (Object.hasOwn(assets, "capture-opencode.mjs")) {
  assets["capture-opencode.json"] ??= '{"plugin":["./capture-opencode.mjs"]}\n';
}
assets["package.json"] = '{"type":"module"}\n';
const version = createHash("sha256").update(JSON.stringify(assets)).digest("hex");
const bundles = p.join(app, "recovery-runtimes");
const bundle = p.join(bundles, version);
const runtime = p.join(bundle, "runtime.mjs");
fs.mkdirSync(bundles, { recursive: true, mode: 0o700 });
if (!fs.existsSync(bundle)) {
  const staging = fs.mkdtempSync(p.join(bundles, ".staging-"));
  try {
    for (const [name, text] of Object.entries(assets)) {
      fs.writeFileSync(p.join(staging, name), text, { mode: 0o600, flag: "wx" });
    }
    try { fs.renameSync(staging, bundle); }
    catch (error) { if (!fs.existsSync(bundle)) throw error; }
  } finally {
    if (fs.existsSync(staging)) {
      for (const name of Object.keys(assets)) {
        try { fs.unlinkSync(p.join(staging, name)); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      fs.rmdirSync(staging);
    }
  }
}
for (const [name, text] of Object.entries(assets)) {
  if (fs.readFileSync(p.join(bundle, name), "utf8") !== text) throw new Error("Bundle files differ");
}
const home = require("node:os").homedir();
const state = process.platform === "win32"
  ? process.env.LOCALAPPDATA || p.join(home, "AppData", "Local")
  : p.isAbsolute(process.env.XDG_STATE_HOME || "") ? process.env.XDG_STATE_HOME : p.join(home, ".local", "state");
const db = savedDb ?? process.env.KAVEX_RECOVERY_DB ?? p.join(state, "kavex", "session-recovery", "recovery.sqlite");
const check = spawnSync(process.execPath, [runtime, "status", coreId], {
  env: { ...process.env, KAVEX_RECOVERY_DB: db }, encoding: "utf8", timeout: 6000, windowsHide: true,
});
if (check.status !== 0 || JSON.parse(check.stdout).ok !== true) throw new Error("Database or helper is unavailable");
console.log(JSON.stringify({ enabled: true, node: process.execPath, runtime, db, status: JSON.parse(check.stdout) }));
`;

// exec takes argv. Set the DB in the helper process without interpreting any
// path or command argument as shell source.
const query = `
const { pathToFileURL } = require("node:url");
process.env.KAVEX_RECOVERY_DB = process.argv[1];
process.argv.splice(1, 1);
if (process.argv[2] === "probe") process.env.KAVEX_RECOVERY_CORE_ID = process.argv.splice(3, 1)[0];
import(pathToFileURL(process.argv[1]).href);
`;

function validDescriptor(value) {
  return typeof value?.enabled === "boolean" && [value.node, value.runtime, value.db].every(absolute)
    && /[\\/]runtime\.mjs$/.test(value.runtime);
}

export async function coreId() {
  const response = await hc(["server", "status", "--json"]);
  const id = JSON.parse(response.stdout)?.core?.id;
  if (response.code !== 0 || typeof id !== "string" || !ownerId.test(id)) {
    throw new Error("The local core did not report its stable ID.");
  }
  return id;
}

export async function terminalOnCore(address) {
  const response = await hc(["get", address, "--json"]);
  return response.code === 0 ? JSON.parse(response.stdout) : null;
}

async function readEnrollment(id) {
  const raw = await readTextFile(file());
  const document = raw === null ? { version: 1, machines: {} } : JSON.parse(raw);
  if (document?.version !== 1 || !document.machines || typeof document.machines !== "object" || Array.isArray(document.machines)) {
    throw new Error("The recovery enrollment file could not be read.");
  }
  const entry = Object.hasOwn(document.machines, id) ? document.machines[id] : null;
  if (entry !== null && !validDescriptor(entry)) throw new Error("The saved recovery enrollment has invalid paths.");
  return { raw, document, entry };
}

export async function enrollment(id) {
  return (await readEnrollment(id)).entry;
}

async function stage(programs, id, savedDb) {
  for (const program of programs) {
    try {
      const result = await exec(program, ["-e", install, appHome(), id, ...(savedDb ? [savedDb] : [])]);
      const found = JSON.parse(result.stdout);
      if (result.code === 0 && validDescriptor(found)) return found;
    } catch {}
  }
  throw new Error("Recovery setup needs Node.js 22.13 or later with SQLite, the bundled helper files, and a writable local database.");
}

export async function setEnrollment(id, enabled, prepared = null) {
  const { raw, document, entry } = await readEnrollment(id);
  let next = entry;
  let status;
  // A bundle is immutable. Reuse only one verified in this open Settings page,
  // and only while the saved descriptor still names that exact bundle and DB.
  const verified = entry && prepared && ["node", "runtime", "db"].every(key => entry[key] === prepared[key]);
  if (enabled && !verified) {
    const win = window()?.platform === "windows";
    const programs = win
      ? ["node.exe", "C:/Program Files/nodejs/node.exe", `${home()}/.volta/bin/node.exe`]
      : ["node", "/opt/homebrew/bin/node", "/usr/local/bin/node", `${home()}/.local/bin/node`, `${home()}/.local/share/mise/shims/node`];
    ({ status, ...next } = await stage([...new Set([...(entry ? [entry.node] : []), ...programs])], id, entry?.db));
    // Existing supervisors keep using this database. Switching the runtime is
    // safe, but silently changing the DB would hide their attempts.
    if (entry && entry.db !== next.db) throw new Error("The recovery database path changed. Restore the previous path to enable recovery.");
  } else if (!entry) {
    return;
  }
  const updated = { ...document, machines: { ...document.machines, [id]: { ...next, enabled } } };
  await writeTextFile(file(), JSON.stringify(updated, null, 2) + "\n", raw);
  return { entry: updated.machines[id], status };
}

export async function resumeRuntime(id, previous, ready) {
  if (ready === 1) return previous;
  const { raw, document, entry } = await readEnrollment(id);
  if (!entry || ["node", "runtime", "db", "enabled"].some(key => previous?.[key] !== entry[key])) {
    throw new Error("Recovery enrollment changed. Reopen Recovery and try again.");
  }
  const { status: _status, ...staged } = await stage([entry.node], id, entry.db);
  if (staged.db !== entry.db || (await helper(staged, "status", id)).resumeVersion !== 1) {
    throw new Error("The current recovery helper could not open the saved sessions.");
  }
  const next = { ...staged, enabled: entry.enabled };
  const updated = { ...document, machines: { ...document.machines, [id]: next } };
  await writeTextFile(file(), JSON.stringify(updated, null, 2) + "\n", raw);
  return next;
}

export function openSavedTab(entry, ticket, name, background) {
  const local = spaces().filter(space => space.machine === null);
  const space = local.find(space => space.active) ?? local[0];
  const argv = [entry.node, entry.runtime, "resume-start", entry.db, ticket];
  const folder = home();
  if (space) run("tab.new", { space: space.id, name, folder, argv, background });
  else run("space.new", { machine: null, name: "Recovered sessions", tab: name, folder, argv, background });
}

export async function helper(entry, ...args) {
  const result = await exec(entry.node, ["-e", query, entry.db, entry.runtime, ...args]);
  try {
    const reply = JSON.parse(result.stdout);
    if (reply?.ok === (result.code === 0)) return reply;
  } catch {}
  throw new Error("The recovery helper could not read its database. Check the enrolled Node.js runtime and database path.");
}
