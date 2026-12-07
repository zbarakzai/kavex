import { liveReport, sessionReport } from "./antigravity-state.js";
import { DEFAULT_TITLE } from "./antigravity-launch.js";
import { HC_PLACES, hcPrograms } from "./machine.js";

// Runs under Node.js or Bun on the agent's machine. Title stdout belongs to the person;
// the small allowlisted snapshot goes straight to that terminal's existing session label.
export const BRIDGE = `// Kavex's Antigravity title bridge. Kavex writes this file.
// KAVEX_RECOVERY_ANTIGRAVITY_V1
const sessionReport = ${sessionReport.toString()};
const liveReport = ${liveReport.toString()};
const hcPrograms = ${hcPrograms.toString()};
const places = ${JSON.stringify(HC_PLACES)};
const DEFAULT_TITLE = ${JSON.stringify(DEFAULT_TITLE)};
` + String.raw`
const { readFileSync } = require("node:fs");
const { homedir } = require("node:os");
const { dirname, isAbsolute, join } = require("node:path");
const { spawn, spawnSync } = require("node:child_process");

// Whatever stops the input being read, the person's own title still runs.
let raw = "";
try { raw = readFileSync(0, "utf8"); } catch {}

// Start a best-effort historical report before the title consumes its time
// budget. The independent process owns the SQLite deadline and no title fds.
try {
  const { KAVEX_RECOVERY_NODE: node, KAVEX_RECOVERY_RUNTIME: runtime, KAVEX_RECOVERY_REPORT_TOKEN: token } = process.env;
  if (/^[a-f0-9]{64}$/.test(token || "") && node && runtime && isAbsolute(node) && isAbsolute(runtime)) {
    const { product, cwd, conversation_id, session_id } = JSON.parse(raw);
    if (product === "antigravity" && typeof cwd === "string" && cwd.length <= 4096 &&
        typeof conversation_id === "string" && conversation_id.length === 36 &&
        (session_id === undefined || session_id === conversation_id)) {
      const env = {};
      for (const key of ["HC_TERMINAL_ID", "SYSTEMROOT", "KAVEX_RECOVERY_NODE", "KAVEX_RECOVERY_RUNTIME",
        "KAVEX_RECOVERY_DB", "KAVEX_RECOVERY_REPORT_TOKEN", "KAVEX_RECOVERY_CAPTURE_CONTEXT",
        "KAVEX_RECOVERY_CORE_ID", "KAVEX_RECOVERY_ENROLLMENT_ID"]) {
        if (process.env[key] !== undefined) env[key] = process.env[key];
      }
      const report = spawn(node, [join(dirname(runtime), "capture-more-report.mjs"), "antigravity",
        JSON.stringify({ product, cwd, conversation_id, session_id })],
      { env, detached: true, windowsHide: true, stdio: "ignore" });
      report.on("error", () => {});
      report.unref();
    }
  }
} catch {}

// The original command, saved ready for this system's shell, still gets the unmodified input, in
// the same working directory. agy stops a title command after five seconds; whatever budget is
// left after the title runs goes to hc label, which can take >1 s cold or under load on Windows.
const started = Date.now();
try {
  const command = readFileSync(join(__dirname, "title-original.txt"), "utf8");
  if (command.trim()) {
    const child = spawnSync(command, { shell: true, input: raw, encoding: "utf8", windowsHide: true, timeout: 4000, maxBuffer: 65536 });
    if (child.stdout) process.stdout.write(child.stdout);
  } else process.stdout.write(DEFAULT_TITLE);
} catch {}

try {
  const terminal = process.env.HC_TERMINAL_ID;
  if (!terminal) process.exit(0);
  const state = JSON.parse(raw);
  if (state?.product !== "antigravity") process.exit(0);
  const report = liveReport(state, terminal);
  if (!report) process.exit(0);
  // An empty conversation reports only its identity marker, clearing the previous numbers.
  const label = "antigravity:" + JSON.stringify(report);
  const timeout = Math.max(750, 4500 - (Date.now() - started));
  // From Kavex's own folder, not the project: Windows looks for a bare name in the current folder
  // before PATH, unless NoDefaultCurrentDirectoryInExePath is set.
  for (const program of hcPrograms(places, process.platform === "win32", homedir(), process.env.LOCALAPPDATA)) {
    const child = spawnSync(program, ["label", terminal, "kavex.session=" + label], { cwd: __dirname, windowsHide: true, timeout, stdio: "ignore" });
    if (child.error?.code !== "ENOENT") break;
  }
} catch {}
`;
