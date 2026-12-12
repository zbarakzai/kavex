import * as herdr from "herdr";
import { cleanText, MAX_PINS, noteMessage, screenshotPaths } from "./state.js";

const UNCERTAIN = "Could not confirm delivery. Check the bound agent before sending this feedback again. Your notes were kept.";
const terminalId = /^t[0-9a-z]+$/;
const codexSession = /^(.+)[\\/]sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-[^\\/]*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const SHELLS = new Set([
  "zsh", "bash", "fish", "sh", "dash", "nu", "pwsh", "powershell",
  "cmd", "elvish", "xonsh", "tcsh", "csh", "ksh", "ion",
]);
const DIRECT_INTERPRETERS = new Set(["node", "bun", "deno", "python", "python3", "ruby"]);
const RUNNER_INTERPRETERS = new Set(["npx", "bunx", "pnpm", "yarn", "uv", "uvx", "bundle", "env", "sudo", "nice", "time"]);
const RUNNER_SUBCOMMANDS = new Set(["run", "exec", "dlx", "x"]);
const READY_STATES = new Set(["idle", "done"]);
const BACKGROUND_STILL_RUNNING = /^\d+\s+(?:shells?|agents?|tasks?|monitors?)(?:,\s*\d+\s+(?:shells?|agents?|tasks?|monitors?))*\s+still\s+running$/i;
const RECOVERY_RUNTIME = /(?:^|[\\/])(?:recovery-runtimes[\\/][a-f0-9]+|session-recovery)[\\/]runtime\.mjs$/i;
const RECOVERY_DIRECT_MODES = new Set(["recover", "resume-start", "manual"]);
const VERSIONED_CLAUDE = /[\\/]claude[\\/]versions[\\/]\d+\.\d+\.\d+(?:\.exe)?$/i;
const BARE_VERSION = /^\d+\.\d+\.\d+$/;
const PACKAGE_DIR = /(?:^|[\\/])(?:node_modules[\\/](?:@[^\\/]+[\\/])?|\.bin[\\/]|libexec[\\/])([^\\/]+)(?=[\\/]|$)/gi;
const names = {
  claude: ["claude", "claude-code"], codex: ["codex"], pi: ["pi", "pi-coding-agent"],
  opencode: ["opencode", "opencode2"], cursor: ["cursor", "cursor-agent"],
  copilot: ["copilot", "github-copilot"], amp: ["amp"], grok: ["grok"],
  antigravity: ["agy", "antigravity"], kimi: ["kimi"], kiro: ["kiro", "kiro-cli"],
  hermes: ["hermes"], mastracode: ["mastracode"], qoder: ["qoder", "qodercli"],
  muse: ["muse"], crush: ["crush"], "command-code": ["command-code"],
  "prime-agent": ["prime-agent"], gemini: ["gemini", "gemini-cli"], ollama: ["ollama"],
};
const cmdName = (path) => typeof path === "string"
  ? path.split(/[\\/]/).at(-1).toLowerCase().replace(/^-+/, "").replace(/\.(?:exe|cmd|bat|ps1|[cm]?js|ts|py|rb)$/i, "")
  : "";
const nativePath = (path) => path?.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, "");
const absolutePath = (path) => /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path);
const npmCodex = (argv) => cmdName(argv?.[0]) === "node"
  && typeof argv?.[1] === "string" && /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(argv[1]);
const status = (term) => typeof term?.status === "string" ? term.status : (term?.status?.state ?? term?.report?.state ?? null);
const statusMessage = (term) => {
  const msg = term?.status?.msg ?? term?.report?.msg;
  return typeof msg === "string" ? msg.trim() : "";
};
function hasWorkingRecords(term) {
  return Boolean(term?.records && typeof term.records === "object"
    && Object.values(term.records).some(rec => rec?.state === "working"));
}
// Claude Code reports `state: "working"` with `msg: "N shell(s) still running"`
// and active background `records` while waiting at its prompt with background
// shells (dev server, watcher, caffeinate) still running.
function backgroundShellsOnly(term) {
  return status(term) === "working"
    && BACKGROUND_STILL_RUNNING.test(statusMessage(term))
    && hasWorkingRecords(term);
}
function promptReady(term) {
  return READY_STATES.has(status(term)) || backgroundShellsOnly(term);
}
const reportedApp = (term) => {
  const app = term?.status?.app ?? term?.report?.app;
  return typeof app === "string" && app.trim() ? app.trim().toLowerCase() : null;
};

function knownNames(key, app = null) {
  const list = new Set();
  if (typeof key === "string" && key && key !== "agent" && key !== "shell" && key !== "program") {
    const clean = key.toLowerCase();
    if (!SHELLS.has(clean)) list.add(clean);
    if (Object.hasOwn(names, key)) {
      for (const alias of names[key]) list.add(alias);
    }
  }
  if (typeof app === "string" && app.trim()) {
    const clean = app.trim().toLowerCase();
    if (!SHELLS.has(clean)) list.add(clean);
  }
  return [...list];
}

function parseRecoveryWrapper(argv) {
  if (!Array.isArray(argv) || argv.length < 3) return null;
  // Direct managed launch (`src/recovery.rs` `posix_direct_argv`): `sh -c POSIX_START sh <node> <runtime.mjs> ...`
  // Non-interactive `sh -c` has no job control so it stays the foreground pgrp leader,
  // and exits immediately with the agent (never stays open as an interactive shell).
  if (cmdName(argv[0]) === "sh" && argv[1] === "-c"
    && typeof argv[2] === "string" && argv[2].includes("kavex_recovery_program=") && !/\bexec\b/.test(argv[2])
    && argv.length >= 9) {
    return parseRecoveryWrapper(argv.slice(4));
  }
  const runtime = cmdName(argv[0]);
  if (runtime !== "node" && runtime !== "bun") return null;
  if (typeof argv[1] === "string" && RECOVERY_RUNTIME.test(argv[1])) {
    const action = argv[2];
    if (action === "start" && typeof argv[3] === "string" && argv[4] === "--" && typeof argv[5] === "string") {
      return { mode: "start", node: nativePath(argv[0]), agent: argv[3].toLowerCase(), unwrapped: argv.slice(5) };
    }
    if (RECOVERY_DIRECT_MODES.has(action)) {
      return { mode: action, node: nativePath(argv[0]), agent: null, unwrapped: null };
    }
    return null;
  }
  if (argv[1] === "-e" && typeof argv[2] === "string" && argv[2].includes("KAVEX_RECOVERY_START_ARGV")) {
    return { mode: "bootstrap", node: nativePath(argv[0]), agent: null, unwrapped: null };
  }
  return null;
}

function matchesPackageOrCommand(arg, known) {
  if (typeof arg !== "string" || !arg || arg.startsWith("-")) return false;
  if (known.includes(cmdName(arg))) return true;
  for (const match of arg.matchAll(PACKAGE_DIR)) {
    const pkg = match[1]?.toLowerCase();
    if (pkg && known.includes(pkg)) return true;
  }
  return false;
}

function matchesUnwrappedArgv(argv, fgName, key, known) {
  const first = Array.isArray(argv) && typeof argv[0] === "string" ? argv[0] : "";
  const exe = cmdName(first || fgName);
  if (!exe || SHELLS.has(exe)) return false;
  if (known.includes(exe) || (fgName && !SHELLS.has(fgName) && known.includes(fgName))) return true;
  // Claude Code's native installer symlinks `claude` to `.../claude/versions/2.1.x`.
  if (key === "claude" && (VERSIONED_CLAUDE.test(first) || BARE_VERSION.test(fgName))) return true;
  if (Array.isArray(argv) && (DIRECT_INTERPRETERS.has(exe) || RUNNER_INTERPRETERS.has(exe))) {
    const direct = DIRECT_INTERPRETERS.has(exe);
    for (let i = 1; i < argv.length; i++) {
      const arg = argv[i];
      if (typeof arg !== "string" || !arg) continue;
      if (arg === "-e" || arg === "--eval" || arg === "-c" || arg === "-p") {
        i++;
        continue;
      }
      if (arg === "-m" && (exe === "python" || exe === "python3")) {
        return matchesPackageOrCommand(argv[i + 1], known);
      }
      if (arg.startsWith("-")) continue;
      if (!direct && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(arg) || RUNNER_SUBCOMMANDS.has(arg))) continue;
      return matchesPackageOrCommand(arg, known);
    }
  }
  return false;
}

function sessionIdentity(value) {
  if (typeof value !== "string" || !value) return null;
  if (value.startsWith("antigravity:")) {
    try {
      const parsed = JSON.parse(value.slice("antigravity:".length));
      if (typeof parsed?.session === "string" && parsed.session) {
        return `antigravity:${parsed.session}`;
      }
    } catch {}
  }
  return value;
}

const snapshot = (term) => term && {
  created: term.created_ms, pid: term.pid, foreground: term.foreground?.pid ?? null,
  session: sessionIdentity(term.labels?.["kavex.session"]),
};

// A title, launch label or old OSC report by itself does not prove that a
// shell hasn't retaken the terminal. In particular, HC on Windows may keep
// the agent report after a shell returns to the foreground.
function livePrompt(term, key, app = null) {
  const known = knownNames(key, app);
  if (!known.length) return false;
  if (term?.state !== "live" || !Number.isSafeInteger(term.created_ms)
    || !(term.pid > 0) || !(term.foreground?.pid > 0)) return false;
  const reported = reportedApp(term);
  if (reported) {
    if (!known.includes(reported)) return false;
  } else if (!status(term)) {
    return false;
  }
  const argv = term.foreground.argv;
  const fgName = cmdName(term.foreground.name);
  const recovery = parseRecoveryWrapper(argv);
  if (recovery) {
    if (recovery.mode === "start") {
      if (!known.includes(recovery.agent)) return false;
      return matchesUnwrappedArgv(recovery.unwrapped, "", key, known);
    }
    return true;
  }
  return matchesUnwrappedArgv(argv, fgName, key, known) || (key === "codex" && npmCodex(argv));
}

function sameRun(expected, found, { allowForegroundInit = false, allowSessionInit = false } = {}) {
  if (!expected || !found) return false;
  if (expected.created !== found.created || expected.pid !== found.pid) return false;
  if (expected.foreground !== found.foreground && !allowForegroundInit) return false;
  if (expected.session !== found.session && !(allowSessionInit && expected.session === null)) return false;
  return true;
}

function decode(result) {
  for (const text of [result?.stdout, result?.stderr]) {
    try { return JSON.parse(text); } catch {}
  }
  return null;
}

function activeAgent(host, target) {
  const active = host.spaces().find(space => space.active)?.id;
  if (!active || active !== target.space) return null;
  return host.agents().find(agent => agent.address === target.address && agent.space === active
    && (!target.pane || target.pane === agent.pane) && (!target.tab || target.tab === agent.tab)
    && (!target.program?.key || target.program.key === agent.program?.key));
}

async function checkRecipient(host, target, key, expected, matchOptions = {}) {
  const result = await host.hc(["get", "--json", target.address]);
  const live = decode(result);
  if (result.code !== 0 || live?.address !== target.address || !activeAgent(host, target)
    || !livePrompt(live, key, target.app) || !sameRun(expected, snapshot(live), matchOptions)) {
    throw new Error("The bound agent changed or no longer has a verified local prompt. Open that agent or copy the draft.");
  }
  if (!promptReady(live)) {
    throw new Error("The bound agent is not at an idle prompt. Your notes are still here.");
  }
  return live;
}

function tooLarge(payload) {
  // Windows has a 32K command-line limit, including escaping and the script
  // path. Do not drop notes or silently omit an attachment to fit.
  return payload.length + (payload.match(/["\\]/g)?.length ?? 0) > 27_000;
}

function inlineRequest(term, text, images) {
  const sessionFile = nativePath(term.labels?.["kavex.session"]);
  const [, codexHome, threadId] = sessionFile?.match(codexSession) ?? [];
  const rawArgv = term.foreground?.argv ?? term.argv;
  const recovery = parseRecoveryWrapper(rawArgv);
  const argv = recovery ? (recovery.unwrapped ?? []) : (rawArgv ?? []);
  if (!threadId || !absolutePath(codexHome)
    || argv.some(arg => /^--(?:no-daemon|remote(?:-auth-token-env)?)(?:=|$)/.test(arg))) return null;
  const executable = argv[0] ? nativePath(argv[0]) : undefined;
  return {
    ...(executable ? { executable } : {}),
    ...(npmCodex(argv) ? { launcher: nativePath(argv[1]) } : {}),
    codexHome, threadId, sessionFile, text, images,
  };
}

async function browserNode(host) {
  try {
    const { node } = JSON.parse(await host.readTextFile(`${host.appHome()}/browser/runtime.json`));
    if (typeof node !== "string" || /[\u0000-\u001f\u007f]/.test(node)) return null;
    const path = nativePath(node);
    if (absolutePath(path) && (!/^[a-z]:/i.test(path) || /\.exe$/i.test(path))) return path;
  } catch { /* Older helpers and unavailable profiles still have the usual Node lookup. */ }
  return null;
}

async function runCodexHelper(host, runtime, request, payload, recoveryNode = null) {
  const helper = `${host.appHome()}/mods/browser/codex-delivery.cjs`;
  const launcherNode = request.launcher && absolutePath(request.executable) ? request.executable : null;
  const fallbackNode = recoveryNode && absolutePath(recoveryNode) ? recoveryNode : null;
  for (const node of new Set([runtime, launcherNode, fallbackNode, "node"].filter(Boolean))) {
    try { return await host.exec(node, [helper, payload]); }
    catch (error) {
      // Try the next executable only if this process never started. A running
      // helper with a lost reply might already have submitted the turn.
      if (!error?.message?.startsWith(`cannot run ${node}:`)) throw error;
    }
  }
  return { code: 0, stdout: '{"status":"unavailable"}' };
}

const pause = (ms) => typeof setTimeout === "function"
  ? new Promise((resolve) => setTimeout(resolve, ms))
  : Promise.resolve();
const normalizeScreen = (text) => String(text ?? "").replace(/\s+/g, "");

function countOccurrences(haystack, needle) {
  if (!needle) return 0;
  let count = 0, index = 0;
  while ((index = haystack.indexOf(needle, index)) >= 0) {
    count++;
    index += needle.length;
  }
  return count;
}

function turnStarted(record, beforeTurn, beforeState = "idle", beforeBackgroundOnly = false) {
  const current = status(record);
  if (beforeTurn !== null && Number.isSafeInteger(record?.turn) && record.turn > beforeTurn) return true;
  if (beforeBackgroundOnly) {
    return current === "working" && !backgroundShellsOnly(record);
  }
  return current === "working" || (beforeState === "idle" && current === "done");
}

// While `hc send` is in flight to Codex on Windows ConPTY, Codex's paste-burst
// detector swallows `hc send`'s trailing Enter as a newline, leaving `hc send`
// waiting ~3.5s before returning `started: false`. Watch for the newly pasted
// tail on screen; once the paste burst settles while the exact same live Codex
// process is still idle, send one standalone Enter so `hc send` finishes immediately.
async function assistSwallowedEnter(host, bound, key, expected, beforeLive, references, isDone, wait) {
  const needle = normalizeScreen(references).slice(-24);
  if (needle.length < 6) return;
  const beforeTurn = Number.isSafeInteger(beforeLive?.turn) ? beforeLive.turn : null;
  const beforeState = status(beforeLive);
  const beforeBackgroundOnly = backgroundShellsOnly(beforeLive);
  let baseline = 0;
  if (beforeTurn !== 0) {
    await wait(50);
    if (isDone()) return;
    const initial = await host.hc(["read", bound.address]).catch(() => null);
    if (isDone() || !initial || initial.code !== 0) return;
    baseline = countOccurrences(normalizeScreen(initial.stdout), needle);
  }
  // Let `hc send` complete its ~2s quiet pause without contending on `hc` spawns.
  await wait(beforeTurn === 0 ? 1900 : 1800);
  for (let poll = 0; poll < 20 && !isDone(); poll++) {
    if (poll > 0) await wait(150);
    if (isDone()) return;
    const screen = await host.hc(["read", bound.address]).catch(() => null);
    if (isDone()) return;
    if (screen?.code === 0 && countOccurrences(normalizeScreen(screen.stdout), needle) > baseline) {
      // Wait past `hc send`'s own ~136ms Enter and Codex's paste-burst window
      // (plus the `hc get` verification round-trip below).
      await wait(120);
      if (isDone()) return;
      const probe = await host.hc(["get", "--json", bound.address]).catch(() => null);
      if (isDone() || !probe || probe.code !== 0) return;
      const live = decode(probe);
      if (live?.address !== bound.address || !activeAgent(host, bound)
        || !livePrompt(live, key, bound.app) || !sameRun(expected, snapshot(live))) return;
      if (turnStarted(live, beforeTurn, beforeState, beforeBackgroundOnly)
        || status(live) !== beforeState || backgroundShellsOnly(live) !== beforeBackgroundOnly) return;
      await host.hc(["keys", "--json", bound.address, "enter"]).catch(() => {});
      return;
    }
  }
}

// Fallback when `hc send` already timed out with `started: false` and the exact
// same live agent process is still sitting at a ready prompt.
async function confirmSwallowedEnter(host, bound, key, expected, beforeLive, sendAnswer, wait) {
  const beforeTurn = Number.isSafeInteger(beforeLive?.turn) ? beforeLive.turn : null;
  const beforeState = status(beforeLive);
  const beforeBackgroundOnly = backgroundShellsOnly(beforeLive);
  if (beforeTurn !== null && Number.isSafeInteger(sendAnswer?.turn) && sendAnswer.turn > beforeTurn) return true;
  if (!READY_STATES.has(sendAnswer?.status) && !(beforeBackgroundOnly && sendAnswer?.status === "working")) return false;
  const probe = await host.hc(["get", "--json", bound.address]);
  const live = decode(probe);
  if (probe.code !== 0 || live?.address !== bound.address || !activeAgent(host, bound)
    || !livePrompt(live, key, bound.app) || !sameRun(expected, snapshot(live))) return false;
  if (turnStarted(live, beforeTurn, beforeState, beforeBackgroundOnly)) return true;
  if (status(live) !== beforeState || backgroundShellsOnly(live) !== beforeBackgroundOnly) return false;
  const pressed = await host.hc(["keys", "--json", bound.address, "enter"]);
  if (pressed.code !== 0) return false;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await wait(200);
    const check = await host.hc(["get", "--json", bound.address]);
    const current = decode(check);
    if (check.code !== 0 || current?.address !== bound.address || !sameRun(expected, snapshot(current))) return false;
    if (turnStarted(current, beforeTurn, beforeState, beforeBackgroundOnly)) return true;
    if (status(current) !== beforeState || backgroundShellsOnly(current) !== beforeBackgroundOnly) return false;
  }
  return false;
}

export function createBrowserNoteDelivery(host, { wait: defaultWait = pause } = {}) {
  const inFlight = new Set();
  const recorded = new Map(), uncertain = new Set();
  function remember(batch, outcome) {
    recorded.set(batch, outcome);
    if (recorded.size > 64) recorded.delete(recorded.keys().next().value);
  }

  return async function submitBrowserNotes(target, notes, options = {}) {
    const wait = typeof options?.wait === "function" ? options.wait : defaultWait;
    if (!terminalId.test(target?.address ?? "")) throw new Error("Choose a local coding agent to send feedback.");
    if (!Array.isArray(notes) || !notes.length || notes.length > MAX_PINS || notes.some(note => !note || typeof note !== "object")) {
      throw new Error("Choose between one and ten browser notes to send.");
    }
    // Freeze the one recipient and batch before the first await. Never select
    // another terminal if the person switches space or the address disappears.
    const chosen = activeAgent(host, target);
    const key = chosen?.program?.key;
    const app = chosen?.app ?? target?.app ?? null;
    const observed = host.terminals().find(term => term.address === target.address);
    if (!chosen || !observed || observed.state !== "live" || !Number.isSafeInteger(observed.created_ms) || !(observed.pid > 0)) {
      throw new Error("There is no verified local coding agent prompt for these notes. Open the bound agent or copy the draft.");
    }
    const observedVerified = livePrompt(observed, key, app);
    const observedFg = cmdName(observed.foreground?.argv?.[0] || observed.foreground?.name);
    // `EventLines` receives OSC 7501 `status` before the next `foreground` poll.
    // If the cache still shows the parent shell (or none), verify via `hc get`.
    const pendingForeground = !observedVerified && (
      !observed.foreground?.pid || (observed.foreground.pid === observed.pid && SHELLS.has(observedFg))
    );
    if (!observedVerified && !pendingForeground) {
      throw new Error("There is no verified local coding agent prompt for these notes. Open the bound agent or copy the draft.");
    }
    const bound = { address: chosen.address, space: chosen.space, pane: chosen.pane, tab: chosen.tab, app, program: { key } };
    let expected = snapshot(observed);
    const session = typeof options?.session === "string" ? options.session : undefined;
    const images = screenshotPaths(notes);
    const references = noteMessage(notes, { session });
    const inline = images.length ? noteMessage(notes, { screenshots: "inline", session }) : null;
    const keysFor = (snap) => notes.map(note => JSON.stringify([bound.address, snap, note.id ?? note.note]));
    let noteKeys = keysFor(expected);
    let batch = JSON.stringify([noteKeys, references]);
    if (observedVerified) {
      if (noteKeys.some(note => uncertain.has(note))) throw new Error(UNCERTAIN);
      const existing = recorded.get(batch);
      if (existing) return existing;
    }
    if (inFlight.has(bound.address)) throw new Error("Feedback is already being sent to this agent.");
    if (tooLarge(references)) throw new Error("This feedback is too large to send at once. Send fewer notes or selections.");
    inFlight.add(bound.address);
    let dispatched = false;
    try {
      let [runtime, live] = await Promise.all([
        inline && key === "codex" ? browserNode(host) : Promise.resolve(null),
        checkRecipient(host, bound, key, expected, { allowForegroundInit: pendingForeground, allowSessionInit: true }),
      ]);
      // Freeze the authoritative snapshot returned by `hc get` for dedup/uncertainty and follow-up probes.
      expected = snapshot(live);
      noteKeys = keysFor(expected);
      batch = JSON.stringify([noteKeys, references]);
      if (noteKeys.some(note => uncertain.has(note))) throw new Error(UNCERTAIN);
      const existing = recorded.get(batch);
      if (existing) return existing;

      const request = inline && key === "codex" ? inlineRequest(live, inline, images) : null;
      if (request) {
        request.evidenceDir = `${host.appHome()}/browser/evidence`;
        const payload = JSON.stringify(request);
        if (tooLarge(payload)) throw new Error("These images and notes are too large to send at once. Send a smaller batch.");
        const recoveryNode = parseRecoveryWrapper(live.foreground?.argv)?.node ?? null;
        dispatched = true;
        const reply = await runCodexHelper(host, runtime, request, payload, recoveryNode);
        const answer = decode(reply);
        if (reply.code === 0 && answer?.status === "sent") {
          const outcome = { screenshots: "inline" };
          remember(batch, outcome);
          return outcome;
        }
        if (reply.code !== 0 || !["unavailable", "not-sent"].includes(answer?.status)) throw new Error(UNCERTAIN);
        dispatched = false; // Helper explicitly did not send a turn request.
        if (answer.status === "not-sent") throw new Error(cleanText(answer.reason, 230) || "Codex was not ready to receive the images.");
        live = await checkRecipient(host, bound, key, expected);
      }
      const readyState = status(live);
      if (!promptReady(live)) {
        throw new Error("The bound agent is not at an idle prompt. Your notes are still here.");
      }
      // Kavex opens every agent in a shell that stays when it quits, so the
      // terminal's own program is that shell: checkRecipient has just seen the
      // agent itself in front. `hc send --if` only accepts `idle` or `working`,
      // while agents such as Claude Code rest in `done` after a turn (or report
      // `working` with `"N shell(s) still running"` while background shells stay
      // open); keep `--if idle` when `idle` and use plain guarded `hc send`
      // (still refusing `blocked` and waiting for a person's draft) otherwise.
      dispatched = true;
      let sendDone = false;
      const sendArgs = readyState === "idle"
        ? ["send", "--json", "--if", "idle", bound.address, references]
        : ["send", "--json", bound.address, references];
      const sendPromise = host.hc(sendArgs);
      sendPromise.then(() => { sendDone = true; }, () => { sendDone = true; });
      if (key === "codex") {
        void assistSwallowedEnter(host, bound, key, expected, live, references, () => sendDone, wait);
      }
      const reply = await sendPromise;
      if (reply.code !== 0) {
        const failure = decode(reply)?.error;
        if (["blocked", "status_mismatch", "not_found", "finished"].includes(failure?.kind)) {
          dispatched = false;
          throw new Error(cleanText(failure.message, 230) || "The bound agent was not ready. Your notes were kept.");
        }
        throw new Error(UNCERTAIN);
      }
      const sendAnswer = decode(reply);
      if (sendAnswer?.started === false
        && !await confirmSwallowedEnter(host, bound, key, expected, live, sendAnswer, wait)) {
        throw new Error(UNCERTAIN);
      }
      const outcome = { screenshots: images.length ? "files" : "none" };
      remember(batch, outcome);
      return outcome;
    } catch (error) {
      if (!dispatched) throw error;
      for (const note of noteKeys) uncertain.add(note);
      throw new Error(UNCERTAIN);
    } finally {
      inFlight.delete(bound.address);
    }
  };
}

export const submitBrowserNotes = createBrowserNoteDelivery(herdr);
