import { appHome, exec, hc, home, panes, readTextFile, run, spaces, window, writeTextFile } from "herdr";
import { hostPath } from "./recovery-shared.js";

const ownerId = /^[a-zA-Z0-9_.:-]{1,200}$/;
// Node reports these paths itself. Like the app's launch seam, accept any absolute form.
const absolute = (value) => hostPath(value, { windows: window()?.platform === "windows", device: true });
const file = () => `${appHome()}/recovery-machines.json`;

// Identical files share an immutable bundle. A core replay can still use its
// original helper after Kavex replaces the shipped mod on a later start.
const install = () => `${appHome()}/mods/session-recovery/stage.cjs`;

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
      const result = await exec(program, [install(), appHome(), id, ...(savedDb ? [savedDb] : [])]);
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

// A session whose terminal still has a pane resumes beside it, in its own tab.
// Returns that pane, else opens a new tab.
export function openSavedTab(entry, ticket, name, background, row) {
  const argv = [entry.node, entry.runtime, "resume-start", entry.db, ticket];
  const pane = panes().find(pane => pane.terminal === row.terminalId);
  if (pane) {
    run("pane.split", { pane: pane.pane, direction: "right", argv });
    return pane;
  }
  const local = spaces().filter(space => space.machine === null);
  const saved = row.location;
  const space = saved ? local.find(space => space.id === saved.space) : local.find(space => space.active) ?? local[0];
  const folder = saved && absolute(row.manualCommand?.cwd) ? row.manualCommand.cwd : home();
  // A closed split can leave its tab (and somebody else's shell) intact.
  const sibling = space && saved?.tab && panes().find(candidate => candidate.tab === saved.tab);
  if (sibling) {
    run("pane.split", { pane: sibling.pane, direction: "right", argv });
    return null;
  }
  const [spaceName, tabName] = saved?.where?.split(" / ") ?? [];
  name = tabName || name;
  if (space) run("tab.new", { space: space.id, name, folder, argv, background });
  else run("space.new", { machine: null, name: spaceName || "Recovered sessions", tab: name, folder, argv, background });
  return null;
}

// After an interruption the core restores a kept terminal as a shell. Once the
// resumed agent runs beside it, that idle shell gives the agent its place.
export function closeRestoredShell(pane) {
  const now = panes().find(candidate => candidate.pane === pane.pane);
  if (now?.terminal !== pane.terminal || !now.program?.shell) return;
  if (panes().filter(candidate => candidate.tab === now.tab).length > 1) run("pane.close", { pane: now.pane });
}

export async function helper(entry, ...args) {
  const result = await exec(entry.node, ["-e", query, entry.db, entry.runtime, ...args]);
  try {
    const reply = JSON.parse(result.stdout);
    if (reply?.ok === (result.code === 0)) return reply;
  } catch {}
  throw new Error("The recovery helper could not read its database. Check the enrolled Node.js runtime and database path.");
}
