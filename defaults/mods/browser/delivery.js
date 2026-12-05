import * as herdr from "herdr";
import { cleanText, MAX_PINS, noteMessage, screenshotPaths } from "./state.js";

const UNCERTAIN = "Could not confirm delivery. Check the bound agent before sending this feedback again. Your notes were kept.";
const terminalId = /^t[0-9a-z]+$/;
const codexSession = /^(.+)[\\/]sessions[\\/]\d{4}[\\/]\d{2}[\\/]\d{2}[\\/]rollout-[^\\/]*?([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const names = {
  claude: ["claude", "claude-code"], codex: ["codex"], cursor: ["cursor-agent"],
  pi: ["pi"], opencode: ["opencode"], copilot: ["copilot", "github-copilot"],
  amp: ["amp"], gemini: ["gemini"], grok: ["grok"], antigravity: ["agy", "antigravity"],
};
const cmdName = (path) => typeof path === "string" ? path.split(/[\\/]/).at(-1).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1|js)$/, "") : "";
const nativePath = (path) => path?.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, "");
const absolutePath = (path) => /^(?:[a-z]:[\\/]|\/(?!\/))/i.test(path);
const knownNames = (key) => Object.hasOwn(names, key) ? names[key] : [];
const npmCodex = (argv) => cmdName(argv?.[0]) === "node"
  && typeof argv?.[1] === "string" && /[\\/]node_modules[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(argv[1]);
const status = (term) => term?.status?.state ?? term?.status ?? term?.report?.state;
const snapshot = (term) => term && {
  created: term.created_ms, pid: term.pid, foreground: term.foreground?.pid,
  session: term.labels?.["kavex.session"] ?? null,
};

// A title, launch label or old OSC report by itself does not prove that a
// shell hasn't retaken the terminal. In particular, HC on Windows may keep
// the agent report after a shell returns to the foreground.
function livePrompt(term, key) {
  const known = knownNames(key);
  const argv = term?.foreground?.argv;
  const foreground = cmdName(argv?.[0] || term?.foreground?.name);
  return term?.state === "live" && Number.isSafeInteger(term.created_ms)
    && term.pid > 0 && term.foreground?.pid > 0
    && known.includes(term.status?.app ?? term.report?.app)
    && (known.includes(foreground) || (key === "codex" && npmCodex(argv)));
}

function sameRun(expected, found) {
  return found && expected.created === found.created && expected.pid === found.pid
    && expected.foreground === found.foreground && expected.session === found.session;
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

async function checkRecipient(host, target, key, expected) {
  const result = await host.hc(["get", "--json", target.address]);
  const live = decode(result);
  if (result.code !== 0 || live?.address !== target.address || !activeAgent(host, target)
    || !livePrompt(live, key) || !sameRun(expected, snapshot(live))) {
    throw new Error("The bound agent changed or no longer has a verified local prompt. Open that agent or copy the draft.");
  }
  if (!["idle", "done"].includes(status(live))) {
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
  const argv = term.foreground.argv ?? term.argv;
  if (!threadId || !absolutePath(codexHome)
    || argv.some(arg => /^--(?:no-daemon|remote(?:-auth-token-env)?)(?:=|$)/.test(arg))) return null;
  return {
    executable: nativePath(argv[0]), ...(npmCodex(argv) ? { launcher: nativePath(argv[1]) } : {}),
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

async function runCodexHelper(host, runtime, request, payload) {
  const helper = `${host.appHome()}/mods/browser/codex-delivery.cjs`;
  const launcherNode = request.launcher && absolutePath(request.executable) ? request.executable : null;
  for (const node of new Set([runtime, launcherNode, "node"].filter(Boolean))) {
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

function turnStarted(record, beforeTurn) {
  return ["working", "done"].includes(status(record))
    || (beforeTurn !== null && Number.isSafeInteger(record?.turn) && record.turn > beforeTurn);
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
        || !livePrompt(live, key) || !sameRun(expected, snapshot(live))) return;
      if (turnStarted(live, beforeTurn) || status(live) !== "idle") return;
      await host.hc(["keys", "--json", bound.address, "enter"]).catch(() => {});
      return;
    }
  }
}

// Fallback when `hc send` already timed out with `started: false` and the exact
// same live agent process is still sitting at an idle prompt.
async function confirmSwallowedEnter(host, bound, key, expected, beforeLive, sendAnswer, wait) {
  if (sendAnswer?.status !== "idle") return false;
  const beforeTurn = Number.isSafeInteger(beforeLive?.turn) ? beforeLive.turn : null;
  if (beforeTurn !== null && Number.isSafeInteger(sendAnswer?.turn) && sendAnswer.turn > beforeTurn) return true;
  const probe = await host.hc(["get", "--json", bound.address]);
  const live = decode(probe);
  if (probe.code !== 0 || live?.address !== bound.address || !activeAgent(host, bound)
    || !livePrompt(live, key) || !sameRun(expected, snapshot(live))) return false;
  if (turnStarted(live, beforeTurn)) return true;
  if (status(live) !== "idle") return false;
  const pressed = await host.hc(["keys", "--json", bound.address, "enter"]);
  if (pressed.code !== 0) return false;
  for (let attempt = 0; attempt < 10; attempt++) {
    if (attempt > 0) await wait(200);
    const check = await host.hc(["get", "--json", bound.address]);
    const current = decode(check);
    if (check.code !== 0 || current?.address !== bound.address || !sameRun(expected, snapshot(current))) return false;
    if (turnStarted(current, beforeTurn)) return true;
    if (status(current) !== "idle") return false;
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
    const observed = host.terminals().find(term => term.address === target.address);
    if (!chosen || !livePrompt(observed, key)) throw new Error("There is no verified local coding agent prompt for these notes. Open the bound agent or copy the draft.");
    const bound = { address: chosen.address, space: chosen.space, pane: chosen.pane, tab: chosen.tab, program: { key } };
    const expected = snapshot(observed);
    const images = screenshotPaths(notes);
    const references = noteMessage(notes);
    const inline = images.length ? noteMessage(notes, { screenshots: "inline" }) : null;
    const noteKeys = notes.map(note => JSON.stringify([bound.address, expected, note.id ?? note.note]));
    const batch = JSON.stringify([noteKeys, references]);
    if (noteKeys.some(note => uncertain.has(note))) throw new Error(UNCERTAIN);
    const existing = recorded.get(batch);
    if (existing) return existing;
    if (inFlight.has(bound.address)) throw new Error("Feedback is already being sent to this agent.");
    if (tooLarge(references)) throw new Error("This feedback is too large to send at once. Send fewer notes or selections.");
    inFlight.add(bound.address);
    let dispatched = false;
    try {
      let [runtime, live] = await Promise.all([
        inline && key === "codex" ? browserNode(host) : Promise.resolve(null),
        checkRecipient(host, bound, key, expected),
      ]);
      const request = inline && key === "codex" ? inlineRequest(live, inline, images) : null;
      if (request) {
        request.evidenceDir = `${host.appHome()}/browser/evidence`;
        const payload = JSON.stringify(request);
        if (tooLarge(payload)) throw new Error("These images and notes are too large to send at once. Send a smaller batch.");
        dispatched = true;
        const reply = await runCodexHelper(host, runtime, request, payload);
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
      if (status(live) !== "idle") throw new Error("The terminal does not report an idle prompt for a guarded text send. Your notes were kept.");
      // Kavex opens every agent in a shell that stays when it quits, so the
      // terminal's own program is that shell: checkRecipient has just seen the
      // agent itself in front. Accepted risk (as for review comments): if the
      // agent quits while HC holds the send for a person's draft, the shell
      // gets the text and Enter (Windows can keep the idle report then).
      dispatched = true;
      let sendDone = false;
      const sendPromise = host.hc(["send", "--json", "--if", "idle", bound.address, references]);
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
