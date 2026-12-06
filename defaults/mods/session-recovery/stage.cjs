// Stages the shipped helper as an immutable bundle and checks it opens the database.
// Settings runs it when Save sessions is turned on; the app runs it at start after an update.
// node stage.cjs <app home> <core id> [database]
const fs = require("node:fs");
const p = require("node:path");
const { createHash } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const [major, minor] = process.versions.node.split(".").map(Number);
if (major < 22 || (major === 22 && minor < 13)) throw new Error("Node.js 22.13 or later is required");
const { DatabaseSync } = require("node:sqlite");
new DatabaseSync(":memory:").close();
const [app, coreId, savedDb] = process.argv.slice(2);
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
