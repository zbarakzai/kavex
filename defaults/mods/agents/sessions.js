// An agent here is a small object (see claude.js). `locate` finds a terminal's session, `helpers`
// its helpers' files, `filter`, `facts` and `add` read their lines, and `numbers` says what they add
// up to. Its `context` needs `total` asked of the agent when it has `asks`, a model. Optional:
// `reports`, `waiting` and `patience` for an agent that labels its own terminal, `setup` and
// `install(files, machine)` for one with files of its own (true once done, or what its row should
// say when it can't be), `keepsOpen` for unwatched writes, or `snapshot` when `locate` returns
// `{ id, result }` directly instead of a session file.

import { agents, hc, machines, setShared, shared, terminals, watchFolder } from "herdr";
import { AGENTS } from "./adapters.js";
import { codexTitles } from "./codex.js";
import { titleKey } from "./titles.js";
import { BLOCK, NO_FILE, due, machineOn } from "./machine.js";

const LABEL = "kavex.session";
const TOTAL = "kavex.total";
const NONE = { state: "none" };
const EMPTY = { state: "empty", say: "No usage yet" };
const WORKED = ["working", "done"];
const EVERY = 2000;
const EVERY_ADDED = 30000;
const TOTALS = "agents.totals";
const CONTEXTS = "agents.contexts";
const SETUP = "agents.setup";
const KEPT = 86400000;
const RETRY = 600000;

export const hasSession = (t) => Boolean(AGENTS[t?.program?.key]);

const machineOf = (address) => (address.includes("/") ? address.split("/")[0] : null);
const onMachine = (on, name) => (on ? `${on}/${name}` : name);
const offline = (on) => machines().find((m) => m.name === on)?.layout === "unavailable";
const leftBehind = (t) => (t.state === "live" && t.program?.shell ? [LABEL, TOTAL].filter((label) => t.labels?.[label]) : []);

function hasRow(term, byAddr, agentAddrs) {
  const visited = new Set();
  for (let t = term; t && !visited.has(t.address); t = t.parent ? byAddr.get(t.parent) : null) {
    visited.add(t.address);
    if (agentAddrs.has(t.address)) return true;
  }
  return false;
}

export class Sessions {
  // `only`: an address, for a dropdown following its one agent.
  constructor(only = null) {
    this.only = only;
    this.live = new Map();
    this.folders = new Set();
    this.asked = new Map();
    this.tried = new Map();
    // Why setup couldn't finish, by agent on a machine, as the row's waiting result.
    this.problems = new Map();
    this.reading = new Map();
    this.last = new Map();
    this.machines = new Map();
    this.indexes = new Map();
  }

  start(cx) {
    this.tick(cx);
    cx.timer.every(EVERY, (cx) => this.tick(cx));
  }

  // Each machine on a pass of its own: a slow one holds up nothing but itself.
  tick(cx) {
    this.startPass(null, cx);
    const all = terminals();
    const byAddr = new Map(all.map((x) => [x.address, x]));
    const agentAddrs = new Set(agents().map((a) => a.address));
    const wanted = all.filter((t) => machineOf(t.address) && (this.follows(t, byAddr, agentAddrs) || (!this.only && leftBehind(t).length)));
    for (const on of new Set(wanted.map((t) => machineOf(t.address)))) {
      if (!offline(on) && due(this.last, on, EVERY_ADDED)) this.startPass(on, cx);
    }
  }

  follows(t, byAddr, agentAddrs) {
    if (t.state !== "live" || !hasSession(t)) return false;
    if (this.only) return t.address === this.only;
    return !machineOf(t.address) || hasRow(t, byAddr, agentAddrs);
  }

  shown(address) {
    const found = this.live.get(address)?.result ?? NONE;
    const { used, percent } = found.context ?? {};
    if (used === undefined || used === null || percent !== undefined) return found;
    const total = found.asks ? shared(TOTALS)?.[onMachine(machineOf(address), found.asks)]?.total : found.context.total;
    // More used than the total means the total is wrong: no percent rather than a wrong one.
    return { ...found, context: total >= used ? { used, total, percent: Math.round((used / total) * 100) } : { used } };
  }

  // What a row says of its context: a whole percent, a dash for an agent yet to report, or nothing.
  contextOf(address) {
    const { state, context } = this.shown(address);
    return state === "waiting" ? "–" : typeof context?.percent === "number" ? Math.round(context.percent) : null;
  }

  // A reused terminal must not inherit the previous conversation's title,
  // even for the frame between a label change and the next session pass.
  titleOf(term) {
    if (!term) return null;
    const session = this.live.get(term.address);
    return session?.title && session.titleKey === titleKey(term) ? session.title : null;
  }

  // A pass that's still reading is left alone. `reading` holds a time because a stopped script
  // can't clear a flag, and it names the one pass per machine that may touch a session: one the
  // machine slept through wakes to find itself replaced, and leaves its old lines unread.
  startPass(on, cx) {
    if (Date.now() - (this.reading.get(on)?.at ?? 0) < 60000) return;
    const pass = { on, at: Date.now() };
    this.reading.set(on, pass);
    cx.spawn(async (cx) => {
      const all = terminals();
      const byAddr = new Map(all.map((x) => [x.address, x]));
      const agentAddrs = new Set(agents().map((a) => a.address));
      const here = all.filter((t) => machineOf(t.address) === on);
      const listed = here.filter((t) => this.follows(t, byAddr, agentAddrs));
      for (const a of this.live.keys()) if (machineOf(a) === on && !listed.some((t) => t.address === a)) this.live.delete(a);
      if (!this.only) await this.tidy(here);
      const needsMachine = listed.some((term) => {
        const agent = AGENTS[term.program.key];
        return !agent.snapshot || (!this.only && agent.setup !== undefined && shared(SETUP)?.[onMachine(on, term.program.key)] !== agent.setup);
      });
      pass.machine = needsMachine ? await this.machine(on).catch(() => null) : null;
      if (!this.only && pass.machine) {
        const labels = listed.filter(t => t.program.key === "codex").map(t => t.labels?.[LABEL]);
        const indexes = await codexTitles(pass.machine, labels, this.indexes.get(on));
        if (!this.current(pass)) return;
        this.indexes.set(on, indexes);
        pass.titles = new Map([...indexes.values()].flatMap(index => [...index.names]));
      }
      for (const term of listed) {
        if (!pass.machine && !AGENTS[term.program.key].snapshot) continue;
        if (!this.only && pass.machine) this.setUp(pass.machine, term.program.key, AGENTS[term.program.key], cx);
        if (this.current(pass) && !(on && offline(on))) await this.follow(term, pass, cx);
      }
      if (!this.current(pass)) return;
      this.reading.delete(on);
      this.share();
    });
  }

  // For the Tabs panel, which can't import this. Only a change goes out, as every mod redraws on one.
  share() {
    if (this.only) return;
    const said = [...this.live.keys()].sort().map((address) => [address, this.contextOf(address)]);
    const contexts = Object.fromEntries(said.filter(([, context]) => context !== null));
    if (JSON.stringify(contexts) !== JSON.stringify(shared(CONTEXTS) ?? {})) setShared(CONTEXTS, contexts);
    // Consult the current panes after async reads. A slow remote pass can outlive a local tab.
    // Live terminal reports are already visible to both tab layouts.
    const titles = {};
    for (const a of agents()) {
      const session = this.live.get(a.address);
      if (session?.title && session.titleKey) titles[session.titleKey] = session.title;
    }
    const previous = shared("agents.titles") ?? {};
    const keys = Object.keys(titles);
    if (keys.length !== Object.keys(previous).length || keys.some(key => titles[key] !== previous[key])) {
      setShared("agents.titles", titles);
    }
  }

  async machine(on) {
    if (!this.machines.has(on)) this.machines.set(on, await machineOn(on));
    return this.machines.get(on);
  }

  // A label outlives the agent that set it, and the next one only sets its own on its first
  // message: back at the shell, it goes, so that one can't show the last one's numbers.
  async tidy(all) {
    for (const t of all) {
      const left = leftBehind(t);
      if (!left.length) continue;
      try {
        await hc(["label", t.address, ...left.map((label) => `${label}=`)]);
      } catch {}
    }
  }

  setUp(machine, key, agent, cx) {
    const name = onMachine(machine.on, key);
    const previousSetup = shared(SETUP)?.[name];
    if (agent.setup === undefined || previousSetup === agent.setup || !due(this.tried, name, RETRY)) return;
    cx.spawn(async () => {
      const done = await agent.install(machine.files, machine, { previousSetup }).catch(() => false);
      if (typeof done !== "string") this.problems.delete(name);
      else if (this.problems.get(name)?.say !== done) this.problems.set(name, { ...agent.waiting, say: done });
      if (done === true) setShared(SETUP, { ...shared(SETUP), [name]: agent.setup });
    });
  }

  // A session stays due until a read gets to its end, so a failed read leaves the last result
  // standing for the next pass to try again, and a change during a read isn't lost.
  async follow(term, pass, cx) {
    const agent = AGENTS[term.program.key];
    let session = this.live.get(term.address);
    try {
      const found = await agent.locate({ term, label: term.labels?.[LABEL], total: term.labels?.[TOTAL], machine: pass.machine });
      if (!this.current(pass)) return;
      // A title callback can report numbers directly, with no conversation file to read.
      if (agent.snapshot) {
        if (!found) return this.unreported(term, agent, cx);
        this.live.set(term.address, found);
        if (JSON.stringify(session?.result) !== JSON.stringify(found.result)) cx.notify();
        return;
      }
      if (found && (found.file !== session?.file || session.program !== term.program.key)) {
        if (session?.title) cx.notify();
        session = { ...found, program: term.program.key, facts: agent.facts(), files: new Map(), torn: new Set(), changes: 1, done: 0 };
        this.live.set(term.address, session);
      } else if (found && found.total !== session.total) {
        session.total = found.total;
        session.changes++;
      }
      if (agent.reports && !session?.file) return this.unreported(term, agent, cx);
      if (found) session.titleKey = titleKey(term);
      if (!session || (session.done === session.changes && this.folders.has(session.folder) && !agent.keepsOpen)) return;
      const { changes } = session;
      const had = JSON.stringify(session.result);
      const result = await this.read(session, agent, pass);
      const title = pass.titles?.get(session.file) ?? (session.facts.customTitle || session.facts.title);
      if (title !== session.title) {
        session.title = title;
        cx.notify();
      }
      if (result) session.done = changes;
      session.result = result ?? session.result ?? EMPTY;
      if (!pass.on) this.watch(session, cx);
      if (session.result.state === "ready" && !this.only && agent.total) this.ask(agent, session.result.asks, pass.machine, cx);
      if (JSON.stringify(session.result) !== had) cx.notify();
    } catch {}
  }

  // An agent that reports its own session and hasn't. Codex's hook runs on its first message, not
  // at launch, so one that hasn't worked yet may simply be new; only one that has is waiting. One
  // that reports at launch is waiting too once it has had time to start.
  unreported(term, agent, cx) {
    const had = this.live.get(term.address);
    const since = had?.since ?? Date.now();
    const late = had?.late || WORKED.includes(term.status) || Date.now() - since >= agent.patience;
    const problem = this.problems.get(onMachine(machineOf(term.address), term.program.key));
    const result = late ? (problem ?? agent.waiting) : EMPTY;
    this.live.set(term.address, { since, late, result });
    if (had?.result !== result) cx.notify();
  }

  current(pass) {
    return this.reading.get(pass.on) === pass;
  }

  // A pass that has been replaced stops here, before it touches anything.
  stopIfReplaced(pass) {
    if (!this.current(pass)) throw new Error("replaced");
  }

  // One helper found rewritten starts the whole session over, and a helper can name more of them.
  async read(session, agent, pass) {
    for (;;) {
      if (!(await this.take(session, session.file, agent, pass))) return null;
      const { facts } = session;
      for (let again = Boolean(agent.helpers); again && session.facts === facts; ) {
        const helpers = await agent.helpers(session, pass.machine);
        this.stopIfReplaced(pass);
        again = helpers.some(({ file }) => !session.files.has(file));
        for (const { file, size } of helpers) {
          if (session.files.get(file)?.size !== size) await this.take(session, file, agent, pass, true);
        }
      }
      if (session.facts === facts) break;
    }
    const numbers = agent.numbers(session.facts, session);
    return numbers ? { state: "ready", ...numbers } : EMPTY;
  }

  // Reads a file's new lines into the session's facts, or returns false if it isn't there. A
  // window starts one block back, which reads again a line caught half written; lines count once,
  // so that's harmless. After its first read, only a file's end is read, and on an added machine
  // only if it has grown.
  //
  // `torn` holds kept lines that wouldn't parse until the whole line turns up: their usage is
  // missing, which an agent can't tell from none. A window's first line is the exception, as it
  // starts inside a line the window before read whole.
  async take(session, file, agent, pass, helper = false) {
    const { machine } = pass;
    for (;;) {
      const kept = session.files.get(file);
      const block = kept?.block ?? 0;
      const { code, stdout } = await machine.lines(file, block, machine.window, agent.filter, (machine.on || agent.keepsOpen) && kept?.done ? kept.size : "");
      this.stopIfReplaced(pass);
      if (code === NO_FILE) return false;
      const lines = stdout.split("\n");
      const size = Number(lines[0]);
      if (!lines[0] || !Number.isFinite(size)) throw new Error("no size");
      if (size < block * BLOCK) {
        session.facts = agent.facts();
        session.files.clear();
        session.torn.clear();
        continue;
      }
      for (let i = 1; i < lines.length; i++) {
        const text = lines[i];
        if (!text) continue;
        try {
          agent.add(session.facts, JSON.parse(text), helper, file);
          for (const part of session.torn) if (text.startsWith(part)) session.torn.delete(part);
        } catch {
          if (i > 1 || block === 0) session.torn.add(text);
        }
      }
      const end = block + machine.window;
      const last = Math.floor(size / BLOCK);
      const done = end > last;
      session.files.set(file, { block: Math.max(0, Math.min(end, last) - 1), size, done });
      if (done) return true;
    }
  }

  // A folder that can't be watched is read every pass.
  watch(session, cx) {
    const { folder } = session;
    if (this.folders.has(folder)) return;
    this.folders.add(folder);
    cx.spawn(async () => {
      try {
        for (;;) {
          const changed = await watchFolder(folder);
          for (const s of this.live.values()) if (s.file && changed.some((path) => path.includes(s.id) || s.files.has(path))) s.changes++;
        }
      } catch {
        this.folders.delete(folder);
      }
    });
  }

  ask(agent, model, machine, cx) {
    const key = onMachine(machine.on, model);
    const kept = shared(TOTALS)?.[key];
    if ((kept && Date.now() - kept.at < KEPT) || !due(this.asked, key, RETRY)) return;
    cx.spawn(async () => {
      const total = await agent.total(model, machine).catch(() => null);
      if (total) setShared(TOTALS, { ...shared(TOTALS), [key]: { total, at: Date.now() } });
    });
  }
}
