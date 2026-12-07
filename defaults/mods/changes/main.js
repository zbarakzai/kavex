// The Changes panel: one repo's diff by scope, a filterable file tree, and git
// actions on the whole diff, a file or a hunk. diff.js, tokens.js, tree.js and
// git.js hold the logic; this file runs git and draws.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar, v_virtual_list, VirtualListScrollHandle, Popover, HoverCard } from "gpui-base";
import { spaces, panes, focused, agents, exec, hc, appHome, readTextFile, watchFolder, theme, run, openOverlay, notify, nextCommand, layout, window, props } from "herdr";
import * as fs from "fs/promises";
import { MOST_ROWS, buttonAt, fileRows, hunkPatch, lineCount, newFile, parseDiff, signature, splitRows, stackedRows, stepped, wrapSpans } from "./diff.js";
import { languageOf, painter } from "./tokens.js";
import { look, popoverOn, soft, MONO, agentLogo, button, iconButton, inputFrame, menuCaption, menuItem, menuSeparator, spinner } from "./look.js";
import { fileIcon, folderIcon } from "./file-icons.js";
import { panelHeader } from "./panel.js";
import { buildTree, filtered, inTreeOrder, jumpList, middle, treeRows } from "./tree.js";
import { DIFF, EMPTY_TREE, READ, SNAPSHOT, chooseBase, parseCounts, parseLog, parseNumstat, parseRefOids, parseRefs, parseStatusV2, planAction, reviewMessage, untrackedPaths } from "./git.js";

const SCOPES = [["unstaged", "Unstaged"], ["staged", "Staged"], ["commit", "Commit"], ["branch", "Branch"], ["turn", "Last turn"]];
const NOTHING = { unstaged: "No unstaged changes", staged: "Nothing staged", commit: "This commit changes no files", branch: "No changes on this branch", turn: "That turn changed nothing" };
const COLORS = { keyword: "ansi5", string: "ansi2", comment: "muted", function: "ansi4", type: "ansi3", number: "ansi1", literal: "ansi6", key: "ansi4" };
const SHUT = "This file's diff is collapsed. Click the row to open it.";

// Code is mono 12, 7.2 px a letter. The gutter holds the line's number; split sides have no marker.
const LINE = 21, GUTTER = 38, SPLIT_GUTTER = 34, MARKER = 18, CODE_RIGHT = 16, CHAR = 7.2;
// A tile of stripes: its repeat divides LINE, so the lines run on from row to row.
const STRIPES = 140;
// A file's header is a card with room above it (but the first) and below it.
const FILE_CARD = 34, FILE_SPACE = 8, FILE_ROW = FILE_CARD + 2 * FILE_SPACE, FILE_BUTTON = 24, FILE_GAP = 8, FILE_END = 6;
const GAP_ROW = 26, NOTE_ROW = 32, SHUT_ROW = 36, COMMENT_TOP = 53, COMMENT_LINE = 18, TREE_ROW = 28, TREE_WIDTH = 230;
// The hunk buttons stay clear of the scrollbar, which takes presses along that edge.
const SPLITS_AT = 400, TREE_MIN = 140, TREE_STATS_AT = 190, FILE_NAV_LABELS_AT = 600, FILE_COUNTER_AT = 340, HUNK_BUTTON = 66, HUNK_BUTTONS = 2 * HUNK_BUTTON + 4, HUNK_MARGIN = 16, PANEL_WIDTH = 680;
// Codex's tree moves on a spring of 0.5 s and 0.1 bounce: this is that spring as a period and a damping.
const TREE_SPRING = { response: 370, damping: 0.9 }, TREE_SNAP = { response: 0 }, TREE_SETTLE = 650, TIP_DELAY = 300;
const JUMP_WIDTH = 380, JUMP_ROW = 30, JUMP_ROWS = 10, UI_CHAR = 7;
const MENU_EASE = { duration: 160, easing: "ease-out" }, MENU_RISE = 6, MENU_REVEAL = 30; // how a dropdown arrives, as the app's own menus do
// Past either, one file shows at a time. Codex allows 9,000 lines; a long list is slower to lay out here.
const MOST_LINES = 6000, MOST_FILES = 128, MOST_LISTED = 2000, MOST_UNTRACKED = 300, EXEC_LIMIT = 8 << 20, STUCK = 45000;

const commas = (n) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const minus = "\u2212";
// Heroicons where they have the glyph, else the design's own (kx).
const CONTROL_ICONS = {
  __proto__: null,
  branch: "kx/branch",
  "find-in-diff": "heroicons/magnifying-glass",
  "split-view": "kx/splitr",
  "file-tree": "kx/tree",
  more: "heroicons/ellipsis-horizontal",
  search: "heroicons/magnifying-glass",
  "chevron-down": "heroicons/chevron-down",
  "chevron-left": "heroicons/chevron-left",
  "chevron-right": "heroicons/chevron-right",
  "chevron-up": "kx/up",
  chat: "kx/chat",
  copy: "kx/copy",
  ext: "kx/ext",
  eye: "kx/eye",
  file: "kx/file",
  info: "kx/info",
  plus: "kx/plus",
  refresh: "kx/refresh",
  send: "kx/send",
  trash: "kx/trash",
};
const iconPath = (name) => `mods/workspace-chrome/icons/${CONTROL_ICONS[name] ?? name}.svg`;
const icon = (name, size = 16) => svg(iconPath(name)).size(size).flex_none();
const store = (name, fallback) => { try { return JSON.parse(localStorage.getItem(name) ?? "null") ?? fallback; } catch { return fallback; } };
const keep = (name, value) => localStorage.setItem(name, JSON.stringify(value));
const findNode = (node, id) => { if (!node || typeof node !== "object") return null; if (node.id === id) return node; for (const child of node.children ?? []) { const hit = findNode(child, id); if (hit) return hit; } return null; };

const slash = (path) => (path ? path.replaceAll("\\", "/") : "");

// Local git root lookup via fs.readdir: avoids spawning `git rev-parse` on every refresh.
// Returns string root if found as a regular `.git` dir, null if definitely not a git repo,
// or undefined if indeterminate (worktree `.git` file, missing folder, or outside fs read roots).
async function findLocalGitRoot(cwd) {
  let dir = slash(cwd).replace(/\/+$/, "");
  if (!dir) return null;
  for (let depth = 0; depth < 64; depth++) {
    let found;
    try { found = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return undefined; }
    const git = found.find((e) => e.name === ".git");
    if (git) return git.isDirectory() ? dir : undefined;
    const at = dir.lastIndexOf("/");
    if (at <= 0 || (at === 2 && dir[1] === ":")) return null;
    dir = dir.slice(0, at);
  }
  return undefined;
}

function countTextLines(text) {
  if (!text || text.includes("\0")) return null;
  let n = 1;
  const end = text.endsWith("\n") ? text.length - 1 : text.length;
  for (let i = 0; i < end; i++) if (text.charCodeAt(i) === 10) n++;
  return n;
}

function location() {
  const space = spaces().find((s) => s.active), f = focused();
  const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on };
}
const key = () => JSON.stringify(location());

async function snapshot(root, on) {
  const r = await exec("sh", ["-c", SNAPSHOT], { cwd: root, on });
  if (r.code !== 0) throw new Error(r.stderr.trim() || "Cannot save a snapshot of this repo");
  return r.stdout.trim();
}

export default class Changes extends View {
  init(_props, cx) {
    const view = store("view", {});
    this.scope = view.scope ?? "unstaged"; this.wrap = Boolean(view.wrap); this.tight = Boolean(view.tight);
    this.split = Boolean(view.split); this.showTree = view.tree !== false; this.unfold = Boolean(view.unfold);
    this.width = PANEL_WIDTH; this.scrollX = 0; this.gen = 0; this.treeTurn = 0;
    this.files = []; this.rows = []; this.sizes = []; this.byId = new Map(); this.lines = [];
    this.fileIndex = new Map(); this.mergeCache = new Map(); this.totalAdd = 0; this.totalDel = 0;
    this.diffHover = false; this.visibleRange = { start: 0, end: 40 };
    this.cachedTheme = null; this.cachedLook = null; this.cachedTones = null;
    this.localGitDir = false; this.lastPoll = Date.now();
    this.gaps = new Map(); this.shutDirs = new Set(); this.shut = new Set(); this.comments = []; this.viewed = {};
    this.statuses = {}; this.turns = store("turns", {}); this.refs = []; this.commits = []; this.branches = []; this.staged = 0;
    this.job = null; this.spans = new Map();
    this.handle = cx.focus_handle();
    this.scroll = VirtualListScrollHandle.new(); this.treeScroll = VirtualListScrollHandle.new(); this.jumpScroll = VirtualListScrollHandle.new();

    this.filter = "";
    this.filterInput = InputState.new({ placeholder: "Filter files" });
    this.filterInput.on("change", (_e, cx) => { this.filter = this.filterInput.value(); this.buildTree(); cx.notify(); });
    this.baseFilter = "";
    this.baseInput = InputState.new({ placeholder: "Find a branch…" });
    this.baseInput.on("change", (_e, cx) => { this.baseFilter = this.baseInput.value(); cx.notify(); });
    this.commentInput = InputState.new({ placeholder: "Leave a comment" });
    this.commentInput.on("submit", (_e, cx) => this.saveComment(cx));
    this.jumpWanted = ""; this.jumpAt = 0;
    this.jumpInput = InputState.new({ placeholder: "Jump to file" });
    this.jumpInput.on("change", (_e, cx) => {
      const wanted = this.jumpInput.value();
      if (wanted === this.jumpWanted) return;
      this.jumpWanted = wanted; this.jumpAt = 0;
      this.jumpScroll.scroll_to_item(0);
      cx.notify();
    });
    this.jumpInput.on("submit", (_e, cx) => this.jumpTo(jumpList(this.files, this.jumpWanted)[this.jumpAt], cx));

    this.refresh(cx);
    cx.timer.every(10000, (cx) => {
      if (this.watched && Date.now() - this.lastPoll < 60000) return;
      this.refresh(cx);
    });
    cx.timer.every(1500, (cx) => this.watchTurns(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "revert" && this.pending) {
          const { target, context } = this.pending;
          this.pending = null;
          if (context === this.context) this.apply("revert", target, cx);
        }
        cx.notify();
      }
    });
  }

  saveView() {
    keep("view", { scope: this.scope, wrap: this.wrap, tight: this.tight, split: this.split, tree: this.showTree, unfold: this.unfold });
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    cx.spawn(async (cx) => {
      try {
        while (this.watched === root) {
          await watchFolder(root);
          if (this.watched === root) this.refresh(cx);
        }
      } catch { this.watched = null; }
    });
  }

  reset(context) {
    this.context = context; this.root = null; this.localGitDir = false; this.spec = null; this.raw = null; this.files = []; this.open = null;
    this.gaps = new Map(); this.shutDirs = new Set(); this.shut = new Set(); this.tooLong = false; this.error = null; this.note = null; this.empty = null;
    this.watched = null; this.large = false; this.limited = false;
    this.draft = null; this.comments = []; this.viewed = {}; this.loadedRoot = null; this.branch = null;
    this.compose();
  }

  clear(message) {
    this.files = []; this.raw = null; this.large = false; this.open = null; this.empty = message; this.compose();
  }

  // The panel may sit behind Files or be closed: then it only notes that it's behind.
  shown() {
    if (props()?.overlay || panes().some((p) => p.mod === "changes")) return true;
    const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    return !panel || (!panel.hidden && body?.active === "changes");
  }

  refresh(cx) {
    if (this.busy) return;
    // The runtime stops a step that runs too long and its `finally` never comes, so
    // a load can't be trusted to end. Past exec's own limit, this one has died.
    if (this.loading && Date.now() - this.loadStarted < STUCK) { this.again = true; return; }
    if (this.loading) this.note = "Reading this diff took too long";
    const { cwd, on } = location(), context = key();
    if (context !== this.context) this.reset(context);
    if (!cwd) return;
    if (!this.shown()) {
      if (!this.behind) { this.behind = true; cx.notify(); }
      return;
    }
    this.behind = false;
    this.loading = true; this.loadStarted = Date.now(); this.lastPoll = this.loadStarted;
    const gen = this.gen, current = () => key() === context && gen === this.gen;
    const previousRoot = this.root, knownLocalGitDir = this.localGitDir;
    const findRoot = (dir) => exec("git", ["rev-parse", "--show-toplevel"], { cwd: dir, on });
    cx.spawn(async (cx) => {
      let changed = false;
      try {
        let root = previousRoot, localGitDir = knownLocalGitDir;
        if (!root && !on) {
          const local = await findLocalGitRoot(cwd);
          if (local) { root = local; localGitDir = true; }
          else if (local === null) {
            if (!current()) return;
            this.root = null; this.localGitDir = false; this.spec = null; this.error = "Not a git repository"; this.clear(null); changed = true; return;
          }
        }
        if (!root) {
          const top = await findRoot(cwd).catch((error) => {
            // A terminal can keep reporting its old cwd after that folder is moved or removed.
            if (!previousRoot || previousRoot === cwd || !current()) throw error;
            return findRoot(previousRoot);
          });
          if (!current()) return;
          if (top.code !== 0) { this.root = null; this.localGitDir = false; this.spec = null; this.error = "Not a git repository"; this.clear(null); changed = true; return; }
          root = top.stdout.trim();
        }
        if (!current()) return;
        const git = (args) => exec("git", [...READ, ...args], { cwd: root, on });
        if (this.root !== root || this.error !== null) changed = true;
        this.root = root; this.localGitDir = localGitDir; this.on = on; this.error = null;
        this.remember(root);
        this.watch(root, cx);

        const flags = this.tight ? ["-w"] : [];
        const statusArgs = (untracked) => ["status", "--porcelain=v2", "--branch", "-z", "--no-renames", untracked ? "--untracked-files=all" : "--untracked-files=no"];
        const applyStatus = (res) => {
          if (res.code !== 0) throw new Error(res.stderr.trim());
          const st = parseStatusV2(res.stdout);
          if (this.branch !== st.branch || this.staged !== st.staged) changed = true;
          this.hasHead = st.hasHead; this.head = st.head; this.branch = st.branch; this.staged = st.staged;
          return st;
        };

        let spec, prefetched = {};
        if (this.scope === "unstaged") {
          const [statusRes, diffRes] = await Promise.all([git(statusArgs(true)), git(["diff", ...DIFF, ...flags])]);
          if (!current()) return;
          const st = applyStatus(statusRes);
          spec = { args: [], untracked: true };
          prefetched = { diff: diffRes, untracked: st.untracked };
        } else if (this.scope === "staged") {
          const [statusRes, diffRes] = await Promise.all([git(statusArgs(false)), git(["diff", ...DIFF, ...flags, "--cached"])]);
          if (!current()) return;
          applyStatus(statusRes);
          spec = { args: ["--cached"], right: "index" };
          prefetched = { diff: diffRes };
        } else if (this.scope === "commit") {
          const [statusRes, logRes] = await Promise.all([
            git(statusArgs(false)),
            git(["log", "-n", "100", "--format=%H%x00%h%x00%s%x00%cr%x00%P"]),
          ]);
          if (!current()) return;
          applyStatus(statusRes);
          if (!this.hasHead) spec = { empty: "No commits yet" };
          else {
            this.commits = parseLog(logRes.stdout);
            const commit = this.commits.find((c) => c.sha === this.picked) ?? this.commits[0];
            if (!commit) spec = { empty: "No commits yet" };
            else {
              if (this.shownCommit !== commit.sha) changed = true;
              this.shownCommit = commit.sha;
              const left = commit.parent ?? (commit.sha.length === 40 ? EMPTY_TREE : (await git(["hash-object", "-t", "tree", "--stdin"])).stdout.trim());
              spec = { args: [left, commit.sha], right: commit.sha };
            }
          }
        } else if (this.scope === "branch") {
          const originRead = localGitDir
            ? readTextFile(`${root}/.git/refs/remotes/origin/HEAD`).then((s) => {
                const m = /^ref:\s*(.+)$/.exec(s.trim());
                return m ? m[1].trim() : "";
              }).catch(() => "")
            : git(["symbolic-ref", "-q", "refs/remotes/origin/HEAD"]).then((r) => r.stdout.trim());
          const [statusRes, refsRes, originHead] = await Promise.all([
            git(statusArgs(true)),
            git(["for-each-ref", "--sort=-committerdate", "--count=300", "--format=%(refname)%00%(objectname)", "refs/heads", "refs/remotes"]),
            originRead,
          ]);
          if (!current()) return;
          const st = applyStatus(statusRes);
          if (!this.hasHead) spec = { empty: "No commits yet" };
          else {
            const { refs, oids } = parseRefOids(refsRes.stdout);
            this.refs = refs;
            const bases = store("bases", {});
            const base = chooseBase(this.branch, this.refs, originHead, bases[root]);
            if (this.base !== base) changed = true;
            this.base = base;
            if (!base) spec = { empty: "No other branch to compare with" };
            else {
              const baseOid = oids.get(base);
              const mergeKey = baseOid && this.head ? `${root}\0${this.head}\0${baseOid}` : null;
              let mergeBase = mergeKey ? this.mergeCache.get(mergeKey) : null;
              if (!mergeBase) {
                const merge = await git(["merge-base", "HEAD", base]);
                if (!current()) return;
                if (merge.code !== 0) spec = { empty: `${this.branch} and ${base} share no history` };
                else {
                  mergeBase = merge.stdout.trim();
                  if (mergeKey) this.mergeCache.set(mergeKey, mergeBase);
                }
              }
              if (!spec) {
                spec = { args: [mergeBase], untracked: true };
                prefetched = { untracked: st.untracked };
              }
            }
          }
        } else {
          const statusRes = await git(statusArgs(false));
          if (!current()) return;
          applyStatus(statusRes);
          spec = await this.resolve(git, root, on);
        }

        if (!current()) return;
        if (spec.empty) {
          if (this.empty !== spec.empty || this.files.length) changed = true;
          this.spec = null; this.clear(spec.empty); return;
        }
        if (this.empty !== null) changed = true;
        this.spec = spec; this.empty = null;
        if (await this.load(git, spec, current, cx, prefetched)) changed = true;
      } catch (e) { if (current()) { this.error = String(e?.message ?? e); this.clear(null); changed = true; } }
      finally {
        this.loading = false;
        if (gen !== this.gen) { this.again = false; this.refresh(cx); }
        else if (this.again) { this.again = false; cx.timer.after(300, (cx) => this.refresh(cx)); }
        if (changed || !this.rows.length) cx.notify();
      }
    });
  }

  remember(root) {
    if (this.loadedRoot === root) return;
    this.loadedRoot = root;
    this.comments = store(`comments:${root}`, []); this.viewed = store(`viewed:${root}`, {});
  }

  // Which two sides this scope compares. `right` names the newer side: "index",
  // a revision, or nothing for the working files.
  async resolve(git, root, on) {
    switch (this.scope) {
      case "staged": return { args: ["--cached"], right: "index" };
      case "turn": {
        const turn = this.turns[`${on ?? ""}:${root}`];
        if (!turn) return { empty: "No agent turn seen yet. Turns count once this panel has been opened." };
        if ((await git(["cat-file", "-e", turn.start])).code !== 0) return { empty: "That turn's snapshot is gone" };
        const end = turn.end ?? await snapshot(root, on);
        return { args: [turn.start, end], right: end };
      }
      default: return { args: [], untracked: true };
    }
  }

  async readUntracked(paths, root, on) {
    const files = [];
    this.limited = paths.length > MOST_UNTRACKED;
    const sliced = paths.slice(0, MOST_UNTRACKED);
    for (let i = 0; i < sliced.length; i += 16) {
      const batch = sliced.slice(i, i + 16);
      const texts = await Promise.all(batch.map((path) => readTextFile(`${root}/${path}`, { on }).catch(() => null)));
      for (let j = 0; j < batch.length; j++) {
        const path = batch[j], text = texts[j];
        if (text === null) files.push({ ...newFile(path, ""), add: 0, del: 0, binary: true, note: "Too large to preview" });
        else if (text.includes("\0")) files.push({ ...newFile(path, ""), add: 0, del: 0, binary: true, note: "Binary file" });
        else { const file = newFile(path, text); files.push({ ...file, add: file.hunks[0]?.newCount ?? 0, del: 0 }); }
      }
    }
    return files;
  }

  async untracked(git, root, on) {
    const status = await git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"]);
    if (status.code !== 0) throw new Error(status.stderr.trim());
    return this.readUntracked(untrackedPaths(status.stdout), root, on);
  }

  // Parses the full diff directly when under EXEC_LIMIT; falls back to --numstat + single-file diff only on overflow.
  async load(git, spec, current, cx, prefetched = {}) {
    const flags = this.tight ? ["-w"] : [];
    const diffPromise = prefetched.diff
      ? Promise.resolve(prefetched.diff)
      : git(["diff", ...DIFF, ...flags, ...spec.args]);
    const freshPromise = spec.untracked
      ? (prefetched.untracked ? this.readUntracked(prefetched.untracked, this.root, this.on) : this.untracked(git, this.root, this.on))
      : Promise.resolve([]);
    const [diffRes, fresh] = await Promise.all([diffPromise, freshPromise]);
    if (diffRes.code !== 0) throw new Error(diffRes.stderr.trim());
    if (!spec.untracked) this.limited = false;
    if (!current()) return false;

    const before = new Map(this.files.map((file) => [file.path, file]));
    let files, large, open, text = "", numstatOut = "";
    const overflow = diffRes.stdout.length >= EXEC_LIMIT;

    if (!overflow) {
      text = diffRes.stdout;
      const parsed = parseDiff(text).filter((f) => !this.tight || f.add + f.del || f.binary || f.conflict);
      const lines = parsed.reduce((n, f) => n + f.add + f.del, 0) + fresh.reduce((n, f) => n + f.add, 0);
      large = parsed.length + fresh.length > MOST_FILES || lines > MOST_LINES;
      if (parsed.length > MOST_LISTED) { parsed.length = MOST_LISTED; this.limited = true; }
      files = inTreeOrder([
        ...parsed.map((file) => {
          const old = before.get(file.path);
          const sig = large ? (old?.add === file.add && old?.del === file.del ? old.sig : null) : signature(file);
          return { ...file, sig };
        }),
        ...fresh.map((file) => ({ ...file, sig: signature(file) })),
      ]);
      open = files.some((f) => f.path === this.open) ? this.open : files[0]?.path ?? null;
      const file = files.find((f) => f.path === open);
      if (large && file && !file.fresh && !file.sig) file.sig = signature(file);
    } else {
      const numstat = await git(["diff", ...DIFF, ...flags, "--numstat", "-z", ...spec.args]);
      if (numstat.code !== 0) throw new Error(numstat.stderr.trim());
      if (!current()) return false;
      numstatOut = numstat.stdout;
      const stats = parseNumstat(numstatOut);
      large = true;
      if (stats.length > MOST_LISTED) { stats.length = MOST_LISTED; this.limited = true; }
      files = inTreeOrder([
        ...stats.filter((stat) => !this.tight || stat.add + stat.del || stat.binary).map((stat) => {
          const old = before.get(stat.path), same = old?.add === stat.add && old?.del === stat.del;
          return { head: [], hunks: [], ...stat, sig: same ? old.sig : null };
        }),
        ...fresh.map((file) => ({ ...file, sig: signature(file) })),
      ]);
      open = files.some((f) => f.path === this.open) ? this.open : files[0]?.path ?? null;
      const file = files.find((f) => f.path === open);
      text = file && !file.fresh ? await this.fileDiff(git, spec, open) : "";
      if (!current()) return false;
      if (file && !file.fresh) {
        if (text.length >= EXEC_LIMIT) Object.assign(file, { hunks: [], head: [], note: "This file's diff is too large to show" });
        else {
          const [parsedFile] = parseDiff(text);
          if (parsedFile) Object.assign(file, parsedFile);
          file.sig = signature(file);
        }
      }
    }

    const seen = [large, large ? open : "", numstatOut, text, ...fresh.map((f) => f.path + f.sig)].join("\0");
    if (seen === this.raw) return false;
    if (large && this.open !== null && this.open !== open && files.some((f) => f.path === this.open)) { this.again = true; return false; }

    const targets = large ? files.filter((f) => f.path === open && !f.fresh) : files;
    const localWorking = !this.on && !spec.right;
    if (localWorking) {
      await this.fillLocalTotals(targets);
      if (!current()) return false;
    }

    this.raw = seen; this.large = large; this.tooLong = false; this.files = files; this.open = open;
    const fileMap = new Map(files.map((f) => [f.path, f]));
    for (const [path, state] of this.gaps) {
      const now = fileMap.get(path);
      if (!now || ((!large || path === open) && now.sig !== state.sig)) this.gaps.delete(path);
    }
    for (const path of this.spans.keys()) if (!fileMap.has(path)) this.spans.delete(path);
    if (this.unfold) {
      await Promise.all(this.shownFiles().map((shown) => this.readForUnfold(shown)));
      if (!current()) return false;
    }
    this.compose();

    if (!localWorking && targets.some((f) => !f.isNew && !f.isDeleted && !f.binary && !f.fresh)) {
      cx.spawn(async (cx) => {
        try {
          await this.fillTotals(targets, git, spec);
          if (!current() || this.raw !== seen) return;
          this.compose();
          cx.notify();
        } catch {}
      });
    }
    return true;
  }

  async fillLocalTotals(files) {
    const known = files.filter((file) => !file.isNew && !file.isDeleted && !file.binary && !file.fresh);
    for (let i = 0; i < known.length; i += 16) {
      const batch = known.slice(i, i + 16);
      const texts = await Promise.all(batch.map((file) => readTextFile(`${this.root}/${file.path}`).catch(() => null)));
      for (let j = 0; j < batch.length; j++) batch[j].total = countTextLines(texts[j]);
    }
  }

  async readForUnfold(file) {
    if (!file || !this.unfold || !file.hunks.length || file.isNew || file.isDeleted) return;
    const state = this.gapState(file.path, file.sig);
    if (state.text === null) state.text = await this.rightText(file);
  }

  async fileDiff(git, spec, path) {
    const r = await git(["diff", ...DIFF, ...(this.tight ? ["-w"] : []), ...spec.args, ...(path ? ["--", path] : [])]);
    if (r.code !== 0) throw new Error(r.stderr.trim());
    return r.stdout;
  }

  async fillFile(file, text, git, spec) {
    if (text.length >= EXEC_LIMIT) { Object.assign(file, { hunks: [], head: [], note: "This file's diff is too large to show" }); return; }
    const [parsed] = parseDiff(text);
    if (parsed) Object.assign(file, parsed);
    file.sig = signature(file);
    if (!this.on && !spec.right) await this.fillLocalTotals([file]);
    else await this.fillTotals([file], git, spec);
  }

  async fillAll(files, text, git, spec) {
    const parsed = new Map(parseDiff(text).map((file) => [file.path, file]));
    for (const file of files) {
      if (file.fresh) continue;
      if (parsed.has(file.path)) Object.assign(file, parsed.get(file.path));
      file.sig = signature(file);
    }
    await this.fillTotals(files, git, spec);
  }

  // How long each file is, which sizes the gap after its last hunk.
  async fillTotals(files, git, spec) {
    const known = files.filter((file) => !file.isNew && !file.isDeleted && !file.binary && !file.fresh).map((file) => file.path);
    if (!known.length) return;
    const where = spec.right === "index" ? ["--cached"] : spec.right ? [spec.right] : [];
    const r = await git(["grep", "-I", "-c", "--null", "-e", "", ...where, "--", ...known]);
    const counts = r.code === 0 ? parseCounts(r.stdout, spec.right === "index" ? null : spec.right) : {};
    for (const file of files) file.total = counts[file.path] ?? null;
  }

  async rightText(file) {
    const right = this.spec?.right;
    if (!right) return readTextFile(`${this.root}/${file.path}`, { on: this.on }).catch(() => null);
    const r = await this.git(["show", `${right === "index" ? "" : right}:${file.path}`]);
    return r.code === 0 ? r.stdout : null;
  }

  git(args) {
    return exec("git", [...READ, ...args], { cwd: this.root, on: this.on });
  }

  gapState(path, sig) {
    if (!this.gaps.has(path)) this.gaps.set(path, { sig, open: new Set(), all: false, text: null });
    return this.gaps.get(path);
  }

  isViewed(file) { return this.viewed[file.path] === file.sig; }

  oneFile() { return this.large || this.tooLong; }
  shownFiles() {
    if (!this.oneFile()) return this.files;
    const file = this.currentFile();
    return file ? [file] : [];
  }

  treeShown() { return this.showTree && this.files.length > 0; }
  treeWidth() { return Math.max(TREE_MIN, Math.min(TREE_WIDTH, Math.round(this.width * 0.36))); }
  // The panel less the body's edges (8 px left, 6 beside the tree or where it was, 2 right) and the tree.
  diffWidth() { return Math.max(120, this.width - 16 - (this.treeShown() ? this.treeWidth() : 0)); }
  canSplit() { return this.diffWidth() >= SPLITS_AT; }
  splitting() { return this.split && this.canSplit(); }
  gutterWidth() { return this.splitting() ? SPLIT_GUTTER : GUTTER; }
  // Split, the two sides have a pixel between them.
  codeWidth() { return this.splitting() ? (this.diffWidth() - 1) / 2 - SPLIT_GUTTER : this.diffWidth() - GUTTER - MARKER; }
  columns() {
    return Math.max(10, Math.floor((this.codeWidth() - CODE_RIGHT) / CHAR));
  }

  heightOf(row, columns) {
    switch (row.kind) {
      case "file": return row.first ? FILE_ROW - FILE_SPACE : FILE_ROW;
      case "gap": return GAP_ROW;
      case "note": return row.shut ? SHUT_ROW : NOTE_ROW;
      case "comment": return COMMENT_TOP + COMMENT_LINE * lineCount(row.comment.text, columns);
      case "pair": return this.wrap ? LINE * Math.max(lineCount(row.left?.text ?? "", columns), lineCount(row.right?.text ?? "", columns)) : LINE;
      default: return this.wrap ? LINE * lineCount(row.text, columns) : LINE;
    }
  }

  // Lays what's shown out as rows; the visible ones are drawn each frame.
  compose() {
    let commentsByPath = null;
    if (this.comments.length) {
      commentsByPath = new Map();
      for (const c of this.comments) {
        const list = commentsByPath.get(c.path);
        if (list) list.push(c);
        else commentsByPath.set(c.path, [c]);
      }
    }
    this.fileIndex = new Map();
    let totalAdd = 0, totalDel = 0;
    for (let i = 0; i < this.files.length; i++) {
      const f = this.files[i];
      this.fileIndex.set(f.path, i);
      totalAdd += f.add;
      totalDel += f.del;
    }
    this.totalAdd = totalAdd;
    this.totalDel = totalDel;
    const files = this.shownFiles(), optionsOf = (file) => {
      const state = this.gaps.get(file.path);
      return { text: state?.text ?? null, total: file.total ?? null, open: state?.open, all: state?.all || this.unfold, comments: commentsByPath?.get(file.path) ?? [] };
    };
    const list = this.oneFile() ? files.flatMap((file) => fileRows(file, optionsOf(file))) : this.withShutNotes(stackedRows(files, this.shut, optionsOf));
    // Shown lines can outgrow what the runtime lays out in a step, as every line of every file does.
    if (!this.oneFile() && list.length > MOST_ROWS) { this.tooLong = true; return this.compose(); }
    const rows = this.splitting() ? splitRows(list) : list, columns = this.columns();
    // A file's rows sit in one well: its first and last round the well's corners.
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      row.top = row.kind !== "file" && (i === 0 || rows[i - 1].kind === "file");
      row.bottom = row.kind !== "file" && (i === rows.length - 1 || rows[i + 1].kind === "file");
      row._rowIndex = i;
      if (row.kind === "pair") {
        if (row.left) row.left._rowIndex = i;
        if (row.right) row.right._rowIndex = i;
      }
    }
    this.lines = list.filter((row) => row.text !== undefined && row.kind !== "note");
    this.longest = this.lines.reduce((most, row) => Math.max(most, row.text.length), 0);
    this.rows = rows;
    this.queuePaint(files);
    this.sizes = rows.map((row) => this.heightOf(row, columns));
    this.byId = new Map(rows.map((row) => [row.id, row]));
    this.maxScroll = 0;
    this.clampScroll();
    this.buildTree();
  }

  // A collapsed file says so under its header, and how to open it again.
  withShutNotes(rows) {
    return rows.flatMap((row) => (row.kind === "file" && this.shut.has(row.path) ? [row, { id: `${row.path}\0shut`, kind: "note", path: row.path, text: SHUT, shut: true }] : [row]));
  }

  // A draw has 50 ms and a big file takes longer, so rows draw plain and color in
  // slices from here. Colors already worked out carry over until a file changes.
  queuePaint(files) {
    this.job = null;
    const parts = new Map();
    for (const file of files) {
      const kept = this.spans.get(file.path), known = kept?.sig === file.sig ? kept.known : new Map();
      this.spans.set(file.path, { sig: file.sig, known });
      parts.set(file.path, { next: painter(languageOf(file.path)), lines: [], at: 0, known, unpainted: false });
    }
    for (const row of this.lines) {
      const part = parts.get(row.path);
      row.spans = part.known.get(row.id) ?? null;
      part.lines.push(row);
      if (!row.spans) part.unpainted = true;
    }
    const waiting = [...parts.values()].filter((part) => part.unpainted);
    if (waiting.length) this.job = { parts: waiting, part: 0 };
  }

  paintSome(ms) {
    const stop = Date.now() + ms;
    const { start, end } = this.visibleRange;
    let hitVisible = false;
    while (this.job && Date.now() < stop) {
      const part = this.job.parts[this.job.part];
      if (!part) { this.job = null; break; }
      for (const limit = Math.min(part.at + 40, part.lines.length); part.at < limit; part.at++) {
        const row = part.lines[part.at];
        row.spans = part.next(row.text);
        part.known.set(row.id, row.spans);
        if (row._rowIndex >= start && row._rowIndex < end) hitVisible = true;
      }
      if (part.at >= part.lines.length) this.job.part++;
    }
    return hitVisible;
  }

  paintRest(cx) {
    if (this.painting) return;
    this.painting = true;
    cx.spawn(async (cx) => {
      try {
        while (this.job) {
          await cx.sleep(1);
          if (this.paintSome(12)) cx.notify();
        }
      } finally { this.painting = false; }
    });
  }

  clampScroll() {
    this.maxScroll = Math.max(0, this.longest * CHAR + CODE_RIGHT - this.codeWidth());
    this.scrollX = Math.min(this.scrollX, this.maxScroll);
  }

  buildTree() {
    const list = filtered(this.files, this.filter);
    this.treeList = treeRows(buildTree(list), this.filter.trim() ? new Set() : this.shutDirs);
  }

  currentFile() { return this.files.find((f) => f.path === this.open) ?? null; }

  // The old file stays up until the new one's diff is in, so nothing flashes empty.
  pickFile(path, cx) {
    if (!this.oneFile()) {
      this.open = path;
      if (this.shut.delete(path)) this.compose();
      this.scrollToFile(path);
      return cx.notify();
    }
    if (path === this.open) return;
    this.open = path;
    const file = this.currentFile(), spec = this.spec, git = (args) => this.git(args);
    cx.spawn(async (cx) => {
      try {
        if (!file.fresh) {
          if (!file.head.length) await this.fillFile(file, await this.fileDiff(git, spec, path), git, spec);
          else {
            if (!file.sig) file.sig = signature(file);
            if (file.total === undefined) {
              if (!this.on && !spec.right) await this.fillLocalTotals([file]);
              else await this.fillTotals([file], git, spec);
            }
          }
        }
        if (this.open !== path) return;
        await this.readForUnfold(file);
        if (this.open !== path) return;
        this.scrollX = 0; this.raw = null;
        this.compose();
        this.scroll.scroll_to_item(0, "top");
      } catch (e) { this.note = String(e?.message ?? e); }
      cx.notify();
    });
    cx.notify();
  }

  scrollToFile(path) {
    const at = this.rows.findIndex((row) => row.kind === "file" && row.path === path);
    if (at >= 0) this.scroll.scroll_to_item(at, "top");
  }

  toggleFile(path, cx) {
    if (!this.shut.delete(path)) this.shut.add(path);
    this.compose();
    this.scrollToFile(path);
    cx.notify();
  }

  toggleAllFiles(cx) {
    this.shut = this.shut.size < this.files.length ? new Set(this.files.map((file) => file.path)) : new Set();
    this.compose();
    this.scroll.scroll_to_item(0, "top");
    cx.notify();
  }

  stepFile(step, cx) {
    const at = this.files.findIndex((f) => f.path === this.open);
    const next = this.files[stepped(at, step, this.files.length)];
    if (next) this.pickFile(next.path, cx);
  }

  setScope(scope, cx) {
    this.scope = scope; this.gen++; this.raw = null; this.files = []; this.empty = null; this.note = null; this.draft = null;
    this.scrollX = 0; this.saveView(); this.compose(); this.refresh(cx);
    this.scroll.scroll_to_item(0, "top");
  }
  reload(cx) {
    this.gen++; this.raw = null; this.saveView(); this.compose(); this.refresh(cx); cx.notify();
  }
  setBase(base, cx) {
    keep("bases", { ...store("bases", {}), [this.root]: base });
    this.reload(cx);
  }

  openGap(row, cx) {
    const file = this.files.find((f) => f.path === row.path);
    if (!file) return;
    const state = this.gapState(file.path, file.sig);
    state.open.add(row.from);
    this.fillGaps(file, state, cx);
  }
  toggleWhole(file, cx) {
    const state = this.gapState(file.path, file.sig);
    state.all = !state.all;
    this.fillGaps(file, state, cx);
  }
  fillGaps(file, state, cx) {
    if (state.text !== null) { this.compose(); cx.notify(); return; }
    cx.spawn(async (cx) => {
      state.text = await this.rightText(file);
      if (state.text === null) this.note = "Cannot read this file to show the rest of it";
      this.compose();
      cx.notify();
    });
  }

  toggleUnfold(cx) {
    this.unfold = !this.unfold; this.tooLong = false;
    this.saveView();
    const files = this.shownFiles();
    cx.spawn(async (cx) => {
      for (const file of files) await this.readForUnfold(file);
      this.compose();
      cx.notify();
    });
    cx.notify();
  }

  // The spring runs only for this toggle: a resize of the panel moves the tree at once.
  toggleTree(cx) {
    const turn = ++this.treeTurn;
    this.showTree = !this.showTree; this.treeMoving = true;
    cx.timer.after(TREE_SETTLE, (cx) => { if (turn === this.treeTurn) { this.treeMoving = false; cx.notify(); } });
    this.saveView(); this.compose(); cx.notify();
  }

  // A reload is quicker than the eye, so the button turns long enough to be seen.
  refreshNow(cx) {
    this.spinning = true;
    cx.timer.after(650, (cx) => { this.spinning = false; cx.notify(); });
    this.reload(cx);
  }

  toggleViewed(file, cx) {
    if (this.isViewed(file)) delete this.viewed[file.path];
    else this.viewed[file.path] = file.sig;
    keep(`viewed:${this.root}`, this.viewed);
    this.compose();
    cx.notify();
  }

  ask(target) {
    const { file = null, hunk = null } = target;
    this.pending = { target, context: this.context };
    const what = hunk !== null ? "this hunk" : file ? file.path : "all of these changes";
    const lost = this.scope === "unstaged" && !file ? " Untracked files are deleted too." : file?.fresh ? " This file isn't in git, so it's deleted for good." : "";
    openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 200, props: { title: "Revert?", detail: `Undoes ${what} in your working files.${lost} This can't be undone.`, command: { name: "changes.revert" } } });
  }

  act(action, target, cx) {
    if (action === "revert") this.ask(target);
    else this.apply(action, target, cx);
  }

  // Fixed to the repo it began on: with no root, git would run in the home folder.
  apply(action, { file = null, hunk = null } = {}, cx) {
    const { root, on, spec, scope, hasHead } = this;
    if (!root || !spec || this.busy) return;
    const plan = planAction(action, scope, { file, hunk, hasHead });
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        if (plan.patch) {
          const text = plan.patch === "hunk" ? hunkPatch(file, hunk) : await this.patchText(plan.patch === "file" ? file : null, root, on, spec);
          await this.applyPatch(text, plan.flags, root, on);
        }
        for (const args of plan.commands ?? []) {
          const r = await exec("git", ["--literal-pathspecs", ...args], { cwd: root, on });
          if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
        }
      } catch (e) { this.note = `${action[0].toUpperCase()}${action.slice(1)} failed: ${e?.message ?? e}`; }
      finally { this.busy = false; this.raw = null; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  async patchText(file, root, on, spec) {
    const r = await exec("git", [...READ, "diff", "--binary", ...DIFF, ...spec.args, ...(file ? ["--", file.path] : [])], { cwd: root, on });
    if (r.code !== 0) throw new Error(r.stderr.trim());
    if (r.stdout.length >= EXEC_LIMIT) throw new Error("This diff is too large to undo at once");
    return r.stdout;
  }

  // exec has no stdin: a patch goes through a file here, an argument on another machine.
  async applyPatch(text, flags, root, on) {
    let r;
    if (on) r = await exec("sh", ["-c", 'p=$1; shift; printf %s "$p" | git apply "$@" -', "apply", text, ...flags], { cwd: root, on });
    else {
      const folder = `${appHome()}/data`, path = `${folder}/changes-${Date.now()}.patch`;
      await fs.mkdir(folder, { recursive: true });
      await fs.writeFile(path, text);
      try { r = await exec("git", ["apply", ...flags, path], { cwd: root }); }
      finally { await fs.unlink(path).catch(() => {}); }
    }
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
  }

  openInEditor(path, line, cx) {
    const full = `${this.root}/${path}`, at = `${full}:${line ?? 1}`, platform = window()?.platform;
    const system = platform === "macos" ? ["open", [full]] : platform === "windows" ? ["cmd", ["/c", "start", "", full]] : ["xdg-open", [full]];
    cx.spawn(async () => {
      for (const [command, args] of [["cursor", ["-g", at]], ["code", ["-g", at]], ["zed", [at]], system]) {
        const r = await exec(command, args).catch(() => null);
        if (r?.code === 0) return;
      }
      notify({ title: "No editor found to open this file", level: "warning" });
    });
  }

  // Last turn: a turn starts when an agent begins working and ends when it stops.
  // A permission prompt in between is the same turn.
  watchTurns(cx) {
    const active = (status) => status === "working" || status === "blocked";
    for (const agent of agents()) {
      const was = this.statuses[agent.address];
      this.statuses[agent.address] = agent.status;
      if (agent.status === "working" && !active(was)) this.markTurn(agent, "start", was === undefined, cx);
      else if (active(was) && !active(agent.status)) this.markTurn(agent, "end", false, cx);
    }
  }

  markTurn(agent, edge, justSeen, cx) {
    const space = spaces().find((s) => s.id === agent.space), on = space?.machine ?? null;
    const cwd = panes().find((p) => p.pane === agent.pane)?.cwd ?? space?.folder;
    if (!cwd) return;
    cx.spawn(async (cx) => {
      try {
        const top = await exec("git", ["rev-parse", "--show-toplevel"], { cwd, on });
        if (top.code !== 0) return;
        const root = top.stdout.trim(), id = `${on ?? ""}:${root}`, turn = this.turns[id];
        if (edge === "start" && justSeen && turn?.agent === agent.address && !turn.end) return;
        if (edge === "end" && turn?.agent !== agent.address) return;
        const tree = await snapshot(root, on);
        if (edge === "start") this.turns[id] = { start: tree, end: null, agent: agent.address, at: Date.now() };
        else this.turns[id].end = tree;
        keep("turns", this.turns);
        if (this.scope === "turn" && root === this.root) { this.raw = null; this.refresh(cx); }
      } catch {}
    });
  }

  startComment(row, cx) {
    const side = row.kind === "del" ? "old" : "new", line = side === "old" ? row.old : row.new;
    this.draft = { id: null, path: row.path, line, side, code: row.text };
    this.commentInput.set_value("");
    this.commentInput.focus();
    cx.notify();
  }
  editComment(comment, cx) {
    this.draft = { ...comment };
    this.commentInput.set_value(comment.text);
    this.commentInput.focus();
    cx.notify();
  }
  saveComment(cx) {
    const text = this.commentInput.value().trim();
    if (!this.draft || !text) return;
    const { draft } = this;
    this.comments = draft.id
      ? this.comments.map((c) => (c.id === draft.id ? { ...c, text } : c))
      : [...this.comments, { ...draft, id: `${Date.now().toString(36)}${this.comments.length}`, text }];
    this.closeDraft(cx);
  }
  dropComment(cx) {
    this.comments = this.comments.filter((c) => c.id !== this.draft?.id);
    this.closeDraft(cx);
  }
  closeDraft(cx) {
    this.draft = null;
    keep(`comments:${this.root}`, this.comments);
    this.compose();
    this.handle.focus();
    cx.notify();
  }
  clearComments(cx) {
    this.comments = [];
    keep(`comments:${this.root}`, this.comments);
    this.compose();
    cx.notify();
  }

  targets() {
    const space = spaces().find((s) => s.active);
    return agents().filter((a) => a.space === space?.id).sort((a, b) => Number(b.focused) - Number(a.focused));
  }

  sendComments(agent, cx) {
    if (this.sending) return;
    const message = reviewMessage(this.comments), count = this.comments.length;
    this.sending = true; this.note = null;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await hc(["send", agent.address, message]).catch((e) => ({ code: 1, stderr: String(e) }));
      this.sending = false;
      if (r.code !== 0) this.note = `Could not send: ${(r.stderr || "").trim() || "the agent didn't take it"}`;
      else { this.clearComments(cx); notify({ title: `Sent ${plural(count, "comment")} to ${agent.program?.name ?? "the agent"}`, level: "success" }); }
      cx.notify();
    });
  }

  openJump() {
    const at = jumpList(this.files, "").findIndex((row) => row.path === this.open);
    this.jumpWanted = ""; this.jumpAt = Math.max(0, at);
    this.jumpInput.set_value("");
    this.jumpScroll.scroll_to_item(this.jumpAt);
    this.jumpInput.focus();
  }

  jumpTo(row, cx) {
    if (!row) return;
    this.menu = null;
    const parts = row.path.split("/");
    for (let end = 1; end < parts.length; end++) this.shutDirs.delete(parts.slice(0, end).join("/"));
    this.buildTree();
    const at = this.treeList.findIndex((item) => item.file?.path === row.path);
    if (at >= 0) this.treeScroll.scroll_to_item(at);
    this.handle.focus();
    this.pickFile(row.path, cx);
    cx.notify();
  }

  // A list row has one click handler: where the press landed says what it was for.
  pressed(event) {
    this.press = { x: event.local_position?.x ?? 0, y: event.local_position?.y ?? 0, width: event.bounds?.width ?? this.diffWidth(), meta: event.modifiers.platform || event.modifiers.control };
  }

  canHunk(row) {
    return (row.kind === "add" || row.kind === "del") && !this.tight;
  }
  stageWord() {
    return this.scope === "unstaged" ? "Stage" : this.scope === "staged" ? "Unstage" : null;
  }

  clickRow(id, cx) {
    const row = this.byId.get(id), press = this.press ?? { x: 0, y: 0, width: 0, meta: false };
    if (!row) return;
    if (row.kind === "file") return this.clickFileRow(row.file, press, cx);
    if (row.kind === "gap") return this.openGap(row, cx);
    if (row.kind === "comment") return this.editComment(row.comment, cx);
    // A note has no line to comment on; the one under a collapsed file opens it.
    if (row.kind === "note") return row.shut ? this.toggleFile(row.path, cx) : undefined;
    const end = press.width - HUNK_MARGIN, sides = row.kind === "pair" ? [row.right, row.left] : [row];
    const changed = sides.find((side) => side && this.canHunk(side));
    if (changed && press.x >= end - HUNK_BUTTONS && press.x <= end) {
      const file = this.files.find((f) => f.path === changed.path), word = this.stageWord();
      if (word && press.x >= end - HUNK_BUTTONS / 2) return this.act(word.toLowerCase(), { file, hunk: changed.hunk }, cx);
      return this.act("revert", { file, hunk: changed.hunk }, cx);
    }
    const half = press.width / 2, right = row.kind === "pair" && press.x >= half;
    const target = row.kind === "pair" ? (right ? row.right : row.left) : row;
    if (!target) return;
    if (press.meta && !this.on) return this.openInEditor(target.path, target.new ?? target.old, cx);
    if ((right ? press.x - half : press.x) <= this.gutterWidth()) this.startComment(target, cx);
  }

  // Its buttons, right to left: the row can't hold handlers, so a press is matched by place.
  // A collapsed file has no `…`.
  fileButtons(file) {
    const steps = [
      { name: "chevron-right", action: (cx) => this.stepFile(1, cx) },
      { name: "chevron-left", action: (cx) => this.stepFile(-1, cx) },
    ];
    if (this.shut.has(file.path)) return steps;
    return [{ name: "more", action: (cx, press, end) => { this.rowMenu = { path: file.path, x: end, y: press.y + 10 }; this.menu = "row"; this.reveal(cx); cx.notify(); } }, ...steps];
  }

  clickFileRow(file, press, cx) {
    const buttons = this.fileButtons(file), end = press.width - FILE_END;
    const at = buttonAt(press.x, end, buttons.length, FILE_BUTTON, FILE_GAP);
    if (at < 0) this.toggleFile(file.path, cx);
    else buttons[at].action(cx, press, end - at * (FILE_BUTTON + FILE_GAP));
  }

  wheel(event, cx) {
    const { x, y } = event.delta;
    const sideways = event.modifiers.shift ? y : Math.abs(x) > Math.abs(y) ? x : 0;
    if (!sideways || this.wrap || !this.maxScroll) return;
    this.scrollX = Math.max(0, Math.min(this.maxScroll, this.scrollX - sideways));
    cx.notify();
  }

  resized(size, cx) {
    if (size.width === this.width) { this.height = size.height; return; }
    const splitting = this.splitting(), columns = this.columns();
    this.width = size.width; this.height = size.height;
    if (splitting !== this.splitting() || (this.wrap && columns !== this.columns())) this.compose();
    else this.clampScroll();
    cx.notify();
  }

  pieces(spans, t) {
    return spans.map(([text, kind]) => {
      const piece = div().flex_none().whitespace_nowrap();
      return kind ? piece.text_color(t[COLORS[kind]]).child(text) : piece.child(text);
    });
  }

  // The first and last rows of a file's well round its outer corners.
  ends(el, row, left = true, right = true) {
    return el.when(row.top && left, (s) => s.rounded_tl(10)).when(row.top && right, (s) => s.rounded_tr(10))
      .when(row.bottom && left, (s) => s.rounded_bl(10)).when(row.bottom && right, (s) => s.rounded_br(10));
  }

  // Unified, a context line keeps an empty marker so its code lines up with the changed ones.
  code(row, columns, t) {
    const tone = this.tones[row.kind];
    const spans = row.spans ?? [[row.text, null]];
    let body;
    if (this.wrap) {
      body = div().flex_1().min_w(0).h_full().overflow_hidden().pr(CODE_RIGHT).font_family(MONO).text_size(12).text_color(tone ? t.diff_text : t.text_secondary)
        .child(v_flex().children(wrapSpans(spans, columns).map((line) => h_flex().h(LINE).items_center().children(this.pieces(line, t)))));
    } else if (this.scrollX === 0) {
      const flat = h_flex().flex_1().min_w(0).h_full().items_center().overflow_hidden().whitespace_nowrap().pr(CODE_RIGHT).font_family(MONO).text_size(12).text_color(tone ? t.diff_text : t.text_secondary);
      body = spans.length === 1 && !spans[0][1] ? flat.child(spans[0][0]) : flat.children(this.pieces(spans, t));
    } else {
      body = div().flex_1().min_w(0).h_full().overflow_hidden().pr(CODE_RIGHT).font_family(MONO).text_size(12).text_color(tone ? t.diff_text : t.text_secondary)
        .child(h_flex().h(LINE).items_center().ml(-this.scrollX).children(this.pieces(spans, t)));
    }
    if (this.splitting()) return body;
    return h_flex().flex_1().min_w(0).h_full().items_start()
      .child(h_flex().w(MARKER).h(LINE).flex_none().items_center().justify_center().font_family(MONO).text_size(12)
        .when(Boolean(tone), (el) => el.text_color(tone.text).child(row.kind === "add" ? "+" : minus)))
      .child(body);
  }

  // `row` is the drawn row, whose ends the gutter's fill rounds with it.
  gutter(side, row, t) {
    const tone = this.tones[side?.kind], number = side ? side.new ?? side.old : "";
    if (!this.wrap) {
      return h_flex().w(this.gutterWidth()).h_full().flex_none().pr(8).items_center().justify_end().font_family(MONO).text_size(11).text_color(t.line_number)
        .when(Boolean(tone) && !this.splitting(), (el) => this.ends(el.bg(tone.gutter), row, true, false))
        .child(String(number));
    }
    return div().w(this.gutterWidth()).h_full().flex_none().when(Boolean(tone) && !this.splitting(), (el) => this.ends(el.bg(tone.gutter), row, true, false))
      .child(h_flex().h(LINE).pr(8).items_center().justify_end().font_family(MONO).text_size(11).text_color(t.line_number).child(String(number)));
  }

  // The side of a change with nothing on it, under its empty gutter.
  stripes(lines) {
    const tile = () => svg("mods/changes/icons/stripes.svg").w(STRIPES).h(LINE).flex_none().text_color(this.tones.stripe);
    const tiles = Math.ceil((this.codeWidth() + SPLIT_GUTTER) / STRIPES), row = () => h_flex().h(LINE).flex_none().children(Array.from({ length: tiles }, tile));
    return div().absolute().inset_0().overflow_hidden().child(v_flex().children(Array.from({ length: lines }, row)));
  }

  // The row's hover layer: a clear sheet, shown whole when the pointer is on it.
  hoverLayer(row, t) {
    const badge = (at) => h_flex().absolute().left(at).top(2).size(17).items_center().justify_center().rounded(6).bg(t.accent).text_color(t.accent_foreground).child(icon("plus", 16));
    const pair = row.kind === "pair";
    const layer = div().id("hover").absolute().inset_0().opacity(0).hover((s) => s.opacity(1))
      .when(!pair || Boolean(row.left), (el) => el.child(badge(2)))
      .when(pair && Boolean(row.right), (el) => el.child(badge(Math.round((this.diffWidth() + 1) / 2) + 2)));
    const changed = pair ? (row.left?.kind === "del" || row.right?.kind === "add") : this.canHunk(row);
    if (!changed || this.tight) return layer;
    const word = this.stageWord();
    const hunk = (label) => h_flex().w(HUNK_BUTTON).h(26).flex_none().items_center().justify_center().rounded(13).bg(t.pill).text_color(t.foreground).text_size(12).font_medium().child(label);
    return layer.child(h_flex().absolute().right(HUNK_MARGIN).top(-3).gap(4).items_center().child(hunk("Revert")).when(Boolean(word), (el) => el.child(hunk(word))));
  }

  toned(t) {
    return {
      add: { row: t.diff_added_row, gutter: t.diff_added_gutter, text: t.added },
      del: { row: t.diff_removed_row, gutter: t.diff_removed_gutter, text: t.removed },
      stripe: soft(t.foreground, "1a"),
    };
  }

  lineRow(row, columns, t) {
    return this.ends(h_flex().relative().w_full().h_full().items_start().bg(this.tones[row.kind]?.row ?? t.well), row)
      .child(this.gutter(row, row, t)).child(this.code(row, columns, t))
      .when(this.diffHover, (el) => el.child(this.hoverLayer(row, t)));
  }

  pairRow(row, columns, t) {
    const lines = Math.round(this.heightOf(row, columns) / LINE);
    const cell = (side, left) => this.ends(h_flex().relative().flex_1().min_w(0).h_full().items_start().bg(this.tones[side?.kind]?.row ?? t.well), row, left, !left)
      .when(!side, (el) => el.child(this.stripes(lines)))
      .child(this.gutter(side, row, t))
      .when(Boolean(side), (el) => el.child(this.code(side, columns, t)));
    return this.ends(h_flex().relative().w_full().h_full().gap(1).items_start().bg(t.well), row)
      .child(cell(row.left, true)).child(cell(row.right, false))
      .when(this.diffHover, (el) => el.child(this.hoverLayer(row, t)));
  }

  gapRow(row, t) {
    return this.ends(h_flex().id("gap").size_full().px(12).gap(8).items_center().bg(t.diff_collapsed_row).text_size(12).text_color(t.muted)
      .hover((s) => s.bg(t.pill).text_color(t.foreground)), row)
      .child(icon("chevron-up", 12))
      .child(`${commas(row.count)} unmodified ${row.count === 1 ? "line" : "lines"}`);
  }

  noteRow(row, t) {
    return this.ends(h_flex().w_full().h_full().px(row.shut ? 14 : 12).gap(8).items_center().bg(t.well).text_size(12).text_color(t.muted), row)
      .when(!row.shut, (el) => el.child(icon("info", 16)))
      .child(div().min_w(0).truncate().child(row.text));
  }

  statsWidth(file) {
    return (commas(file.add).length + commas(file.del).length + 2) * UI_CHAR + 14;
  }

  fileLabelRoom(file, reserved) {
    return Math.max(0, this.diffWidth() - this.statsWidth(file) - reserved);
  }

  fileLabel(file, t, { maxWidth = Infinity } = {}) {
    const parts = file.path.split("/"), name = parts.pop();
    const folder = parts.length ? `${parts.join(" / ")} /` : "";
    const folderRoom = Math.floor((maxWidth - 24 - name.length * UI_CHAR - 8) / UI_CHAR);
    const shownFolder = folder && folderRoom >= 6 ? middle(folder, folderRoom) : "";
    return h_flex().id("changes-file-label").min_w(0).flex_shrink(1).overflow_hidden().gap(8).items_center()
      .child(fileIcon(file.path, t))
      .when(Boolean(shownFolder), (el) => el.child(div().min_w(0).flex_shrink(1).truncate().text_color(t.muted).child(shownFolder)))
      .child(div().min_w(0).flex_shrink(1).truncate().font_medium().when(file.isDeleted, (el) => el.line_through()).child(name));
  }

  stats(file, t, size = 11.5) {
    return h_flex().flex_none().gap(6).font_family(MONO).text_size(size)
      .child(div().whitespace_nowrap().text_color(t.added).child(`+${commas(file.add)}`))
      .child(div().whitespace_nowrap().text_color(t.removed).child(`${minus}${commas(file.del)}`));
  }

  counter(file, t) {
    const at = this.fileIndex.get(file.path) ?? this.files.indexOf(file);
    return div().flex_none().whitespace_nowrap().font_family(MONO).text_size(11).text_color(t.muted).child(`${at + 1} / ${this.files.length}`);
  }

  commentRow(row, t) {
    return this.ends(div().w_full().h_full().pt(6).pb(8).pl(this.gutterWidth() + 8).pr(8).bg(t.well), row).child(
      h_flex().id("note").size_full().px(12).py(10).gap(10).items_start().rounded(10).bg(t.card).hover((s) => s.bg(t.pill))
        .child(icon("chat", 16).mt(1).text_color(t.accent_text))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(12).text_color(t.muted).child(`Line ${row.comment.line}`))
          .child(div().text_color(t.foreground).child(row.comment.text))));
  }

  // A file's header in the list: a card with room around it. A row can't take handlers, so its
  // buttons are matched by place (`fileButtons`); the `…` shows while the pointer is on the card.
  fileRow(row, t) {
    const file = row.file, buttons = this.fileButtons(file), more = buttons.find((b) => b.name === "more");
    const steps = buttons.filter((b) => b !== more).reverse();
    const showCounter = this.diffWidth() >= FILE_COUNTER_AT;
    const actionsWidth = steps.length * (FILE_BUTTON + FILE_GAP) + (more ? FILE_BUTTON : 0);
    const labelRoom = this.fileLabelRoom(file, actionsWidth + (showCounter ? 68 : 0) + 42);
    const step = (name) => h_flex().size(FILE_BUTTON).flex_none().items_center().justify_center().rounded(8).text_color(t.text_secondary).child(icon(name, 16));
    return div().w_full().h_full().pt(row.first ? 0 : FILE_SPACE).pb(FILE_SPACE).child(
      h_flex().id("file").relative().w_full().h(FILE_CARD).pl(12).pr(FILE_END).gap(8).items_center().rounded(10).bg(t.card).hover((s) => s.bg(t.pill))
        .child(h_flex().flex_1().min_w(0).overflow_hidden().gap(8).items_center()
          .child(this.fileLabel(file, t, { maxWidth: labelRoom }))
          .child(this.stats(file, t)))
        .when(showCounter, (el) => el.child(this.counter(file, t)))
        .child(h_flex().flex_none().gap(FILE_GAP).children(steps.map((b) => step(b.name))).when(Boolean(more), (el) => el.child(div().size(FILE_BUTTON).flex_none())))
        .when(Boolean(more), (el) => el.child(div().id("options").absolute().inset_0().opacity(0).hover((s) => s.opacity(1))
          .child(step("more").absolute().right(FILE_END).top((FILE_CARD - FILE_BUTTON) / 2)))));
  }

  drawRow(row, columns, t) {
    switch (row.kind) {
      case "file": return this.fileRow(row, t);
      case "gap": return this.gapRow(row, t);
      case "comment": return this.commentRow(row, t);
      case "note": return this.noteRow(row, t);
      case "pair": return this.pairRow(row, columns, t);
      default: return this.lineRow(row, columns, t);
    }
  }

  tool(id, name, tip, action, t, { on = false } = {}) {
    return this.tip(id, tip, this.toolButton(id, name, tip, t, on).on_click((_e, cx) => action(cx)), t);
  }

  toolButton(id, name, label, t, on = false) {
    return iconButton(t, id, iconPath(name), { size: 28, active: on, label });
  }

  // `.tooltip()` shows nothing here: its layer is looked up on the window's first
  // view, and that is the app's, not a mod's. A hover card gives the same label.
  tip(id, text, trigger, t) {
    return HoverCard.new(`tip-${id}`).open_delay(TIP_DELAY).close_delay(0).trigger(trigger)
      .when(!this.menu, (el) => el.content(div().mt(6).px(10).py(6).rounded(9).bg(t.raised).shadow_sm().text_size(12).text_color(t.foreground).whitespace_nowrap().child(text)));
  }

  popover(id, anchor, trigger, content) {
    const open = this.menu === id;
    return Popover.new(`changes-${id}`).anchor(anchor).open(open)
      .on_open_change((next, cx) => {
        this.menu = next ? id : null;
        if (next) this.reveal(cx);
        if (next && id === "base") { this.baseInput.set_value(""); this.baseFilter = ""; this.baseInput.focus(); }
        if (next && id === "jump") this.openJump();
        if (next && id === "switch") this.openSwitch(cx);
        cx.notify();
      })
      .trigger(trigger).when(open, (el) => el.content(content()));
  }

  // A dropdown starts hidden, then eases in, as the app's own menus do: a transition needs a
  // frame to start from.
  reveal(cx) {
    this.menuIn = false;
    cx.timer.after(MENU_REVEAL, (cx) => { this.menuIn = true; cx.notify(); });
  }

  arrive(box) {
    return box.relative().top(this.menuIn ? 0 : -MENU_RISE).opacity(this.menuIn ? 1 : 0).transition("opacity", MENU_EASE).transition("top", MENU_EASE);
  }

  menuBox(width, t, rows, host = t.surface) {
    return this.arrive(v_flex()).id("changes-menu-box").w(width).p(6).rounded(14).bg(popoverOn(t, host)).shadow_md().text_size(13).text_color(t.foreground)
      .child(v_flex().id("changes-menu-rows").max_h(368).overflow_y_scrollbar().children(rows));
  }

  item(id, label, action, t, { hint = null, on = false, danger = false, enabled = true, icon = null, glyph = null, sub = null } = {}) {
    return menuItem(t, `changes-item-${id}`, { label, hint, sub, glyph, checked: on, danger, disabled: !enabled, icon: icon && iconPath(icon),
      onClick: (_e, cx) => { this.menu = null; action(cx); cx.notify(); } });
  }

  // A menu's own search field, which has the keyboard while the menu is open.
  search(input, t, glass = false) {
    return div().flex_none().p(4).child(inputFrame(t, { focused: true, compact: true })
      .when(glass, (el) => el.child(icon("search", 16).text_color(t.muted)))
      .child(div().flex_1().min_w(0).child(Input.new(input).h_full().text_size(13))));
  }

  // The scope pill beside the title: which changes, and the lines they add and remove.
  scopeControl(t) {
    const label = SCOPES.find(([id]) => id === this.scope)?.[1];
    const add = this.totalAdd, del = this.totalDel;
    const trigger = h_flex().id("changes-scope").h(26).pl(11).pr(10).gap(7).flex_none().items_center().rounded(13).cursor_pointer()
      .bg(this.menu === "scope" ? t.hover_strong : t.pill).hover((s) => s.bg(t.hover_strong))
      .child(label).child(icon("chevron-down", 12).text_color(t.muted))
      .child(div().font_family(MONO).text_size(11.5).text_color(t.added).child(`+${commas(add)}`))
      .child(div().font_family(MONO).text_size(11.5).text_color(t.removed).child(`${minus}${commas(del)}`));
    return this.tip("changes-scope", "Choose which changes to show", this.popover("scope", "top_left", trigger, () => this.menuBox(180, t, SCOPES.map(([id, name]) => this.item(id, name, (cx) => this.setScope(id, cx), t, { on: id === this.scope })))), t);
  }

  // A toolbar trigger: plain until it's hovered, the pill fill while its menu is open.
  trigger(id, menu, t, gap = 7) {
    const open = this.menu === menu;
    return h_flex().id(id).h(28).min_w(0).pl(6).pr(8).gap(gap).items_center().rounded(9).cursor_pointer().text_color(t.text_secondary)
      .when(open, (el) => el.bg(t.pill)).hover((s) => s.bg(open ? t.pill : t.card));
  }

  compareControl(t) {
    if (this.scope === "branch" && this.base) {
      const trigger = this.trigger("changes-base", "base", t, 6)
        .child(icon("branch", 16).text_color(t.muted))
        .child(div().min_w(0).truncate().font_family(MONO).text_size(12).child(`${this.branch ?? ""} → ${this.base}`))
        .child(icon("chevron-down", 12).text_color(t.muted));
      return this.popover("base", "top_left", trigger, () => {
        const wanted = this.baseFilter.toLowerCase(), refs = this.refs.filter((ref) => ref !== this.branch && ref.toLowerCase().includes(wanted)).slice(0, 80);
        return this.menuBox(300, t, [
          this.search(this.baseInput, t),
          menuCaption(t, `Compare ${this.branch} with`),
          ...refs.map((ref) => this.item(`base-${ref}`, ref, (cx) => this.setBase(ref, cx), t, { on: ref === this.base })),
        ]);
      });
    }
    if (this.scope === "commit" && this.commits.length) {
      const shown = this.commits.find((c) => c.sha === this.shownCommit) ?? this.commits[0];
      const sha = (c) => div().flex_none().font_family(MONO).text_size(12).text_color(t.ansi3).child(c.short);
      const trigger = this.trigger("changes-commit", "commit", t, 8)
        .child(sha(shown)).child(div().min_w(0).truncate().child(shown.subject)).child(icon("chevron-down", 12).text_color(t.muted));
      return this.popover("commit", "top_left", trigger, () => this.menuBox(380, t, this.commits.map((c) => this.item(`commit-${c.sha}`, c.subject, (cx) => { this.picked = c.sha; this.reload(cx); }, t, { glyph: sha(c), hint: c.when, on: c.sha === shown.sha }))));
    }
    if (this.scope === "turn" && this.turnLabel()) return div().min_w(0).px(6).truncate().text_color(t.muted).child(this.turnLabel());
    return this.branch ? this.branchControl(t) : div();
  }

  branchControl(t) {
    const trigger = this.trigger("changes-branch", "switch", t)
      .child(icon("branch", 16).text_color(t.muted))
      .child(div().min_w(0).truncate().child(this.branch))
      .child(icon("chevron-down", 12).text_color(t.muted));
    return this.tip("changes-branch", "Switch branch", this.popover("switch", "top_left", trigger, () => {
      const wanted = this.baseFilter.toLowerCase(), list = this.branches.filter((name) => name.toLowerCase().includes(wanted)).slice(0, 80);
      return this.menuBox(300, t, [
        this.search(this.baseInput, t),
        ...list.map((name) => this.item(`switch-${name}`, name, (cx) => this.switchTo(name, cx), t, { on: name === this.branch })),
      ]);
    }), t);
  }

  openSwitch(cx) {
    this.baseInput.set_value(""); this.baseFilter = ""; this.baseInput.focus();
    if (!this.root) return;
    cx.spawn(async (cx) => {
      const r = await this.git(["for-each-ref", "--sort=-committerdate", "--count=300", "--format=%(refname:short)", "refs/heads"]);
      if (r.code === 0) this.branches = r.stdout.split("\n").filter(Boolean);
      cx.notify();
    });
  }

  // Git refuses a switch that would overwrite uncommitted work, and says so.
  switchTo(name, cx) {
    const { root, on } = this;
    if (!root || this.busy || name === this.branch) return;
    this.busy = true; this.note = null;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("git", ["switch", name], { cwd: root, on });
        if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim());
      } catch (e) { this.note = `Switch failed: ${e?.message ?? e}`; }
      finally { this.busy = false; this.raw = null; this.refresh(cx); cx.notify(); }
    });
    cx.notify();
  }

  turnLabel() {
    const turn = this.root ? this.turns[`${this.on ?? ""}:${this.root}`] : null;
    if (!turn) return null;
    const minutes = Math.round((Date.now() - turn.at) / 60000);
    const when = minutes < 1 ? "just now" : minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
    return turn.end ? `Turn from ${when}` : `Turn started ${when}`;
  }

  jumpControl(t) {
    return this.tip("changes-jump", "Jump to file", this.popover("jump", "top_right", this.toolButton("changes-jump", "find-in-diff", "Jump to file", t, this.menu === "jump"), () => this.jumpBox(t)), t);
  }

  jumpRow(row, active, t) {
    const room = Math.floor((JUMP_WIDTH - 32 - row.name.length * UI_CHAR) / UI_CHAR), folder = room >= 6 ? middle(row.folder, room) : "";
    return h_flex().id("row").w_full().h(JUMP_ROW).px(10).gap(8).items_center().rounded(9).when(active, (el) => el.bg(t.pill)).hover((s) => s.bg(active ? t.pill : t.hover))
      .child(div().flex_none().max_w(JUMP_WIDTH - 32).truncate().text_color(t.foreground).child(row.name))
      .when(Boolean(folder), (el) => el.child(div().min_w(0).truncate().text_size(12).text_color(t.muted).child(folder)));
  }

  jumpBox(t) {
    const rows = jumpList(this.files, this.jumpWanted), at = Math.min(this.jumpAt, rows.length - 1);
    const list = v_virtual_list("changes-jump", rows.length, JUMP_ROW, (i) => rows[i].path, (range) => rows.slice(range.start, range.end).map((row) => this.jumpRow(row, rows[at] === row, t)))
      .track_scroll(this.jumpScroll).size_full().on_item_click((path, cx) => this.jumpTo(rows.find((row) => row.path === path), cx));
    return this.arrive(v_flex()).id("changes-jump-box").w(JUMP_WIDTH).mt(4).p(6).rounded(14).bg(popoverOn(t, t.surface)).shadow_md().text_size(13)
      .on_key_down((e, cx) => {
        if ((e.key !== "down" && e.key !== "up") || !rows.length) return;
        this.jumpAt = stepped(at, e.key === "down" ? 1 : -1, rows.length);
        this.jumpScroll.scroll_to_item(this.jumpAt);
        cx.stop_propagation();
        cx.notify();
      })
      .child(this.search(this.jumpInput, t, true))
      .child(rows.length ? div().relative().w_full().flex_none().h(Math.min(rows.length, JUMP_ROWS) * JUMP_ROW).child(list).child(Scrollbar.vertical("changes-jump").viewport_from_layout().absolute().inset_0())
        : div().px(12).py(10).text_color(t.muted).child("No matching files"));
  }

  moreControl(t) {
    return this.tip("changes-more", "Changes options", this.popover("more", "top_right", this.toolButton("changes-more", "more", "Changes options", t, this.menu === "more"), () => {
      const word = this.stageWord(), some = this.files.length > 0;
      return this.menuBox(230, t, [
        this.item("refresh", "Refresh", (cx) => this.reload(cx), t, { icon: "refresh" }),
        this.item("wrap", "Wrap lines", (cx) => { this.wrap = !this.wrap; this.scrollX = 0; this.saveView(); this.compose(); cx.notify(); }, t, { on: this.wrap }),
        this.item("fold", "Hide unchanged lines", (cx) => this.toggleUnfold(cx), t, { on: !this.unfold }),
        this.item("space", "Hide whitespace", (cx) => { this.tight = !this.tight; this.reload(cx); }, t, { on: this.tight }),
        ...(this.oneFile() ? [] : [this.item("all-files", this.shut.size < this.files.length ? "Collapse all diffs" : "Expand all diffs", (cx) => this.toggleAllFiles(cx), t, { enabled: some })]),
        menuSeparator(t),
        ...(word ? [this.item("stage-all", `${word} all`, (cx) => this.act(word.toLowerCase(), {}, cx), t, { icon: "plus", enabled: some })] : []),
        this.item("revert-all", "Revert all", (cx) => this.act("revert", {}, cx), t, { icon: "trash", danger: some, enabled: some }),
      ]);
    }), t);
  }

  // Under the title: what the scope compares with, then the tools.
  toolbar(t) {
    return h_flex().flex_none().pt(2).pr(10).pb(10).pl(12).gap(1).items_center()
      .child(h_flex().flex_1().min_w(0).child(this.compareControl(t)))
      .child(this.jumpControl(t))
      .when(this.canSplit(), (el) => el.child(this.tool("changes-split", "split-view", this.split ? "Switch to unified diff" : "Switch to split diff", (cx) => { this.split = !this.split; this.saveView(); this.compose(); cx.notify(); }, t, { on: this.split })))
      .child(this.tool("changes-tree", "file-tree", this.showTree ? "Hide file tree" : "Show file tree", (cx) => this.toggleTree(cx), t, { on: this.showTree }))
      .child(this.moreControl(t));
  }

  // A large diff's one file at a time, above it.
  fileHeader(file, t) {
    const compact = this.diffWidth() < FILE_NAV_LABELS_AT;
    const showCounter = this.diffWidth() >= FILE_COUNTER_AT;
    const labelRoom = this.fileLabelRoom(file, (compact ? 98 : 230) + (showCounter ? 68 : 0) + 48);
    const trigger = iconButton(t, "changes-file-more", iconPath("more"), { size: 26, active: this.menu === "file", label: "File options" });
    const stepButton = (id, label, glyph, delta) => compact
      ? this.tip(id, label, h_flex().id(id).size(26).flex_none().items_center().justify_center().rounded(13)
          .bg(t.pill).text_color(t.foreground).cursor_pointer().hover((s) => s.bg(t.hover_strong))
          .accessibility_label(label).on_click((_e, cx) => this.stepFile(delta, cx))
          .child(icon(glyph, 12)), t)
      : button(t, id, label, "secondary", { small: true, onClick: (_e, cx) => this.stepFile(delta, cx) });
    return h_flex().h(38).flex_none().mb(8).pl(14).pr(6).gap(8).items_center().rounded(12).bg(t.card)
      .child(h_flex().id("changes-file-lead").flex_1().min_w(0).overflow_hidden().gap(8).items_center()
        .child(this.fileLabel(file, t, { maxWidth: labelRoom }))
        .child(this.stats(file, t)))
      .when(showCounter, (el) => el.child(this.counter(file, t)))
      .child(this.tip("changes-file-more", "File options", this.popover("file", "top_right", trigger, () => this.fileMenu(file, t)), t))
      .child(h_flex().flex_none().gap(compact ? 4 : 6).items_center()
        .child(stepButton("changes-prev", "Previous file", "chevron-left", -1))
        .child(stepButton("changes-next", "Next file", "chevron-right", 1)));
  }

  fileMenu(file, t) {
    const state = this.gaps.get(file.path), viewed = this.isViewed(file), word = this.stageWord();
    return this.menuBox(210, t, [
      ...(word ? [this.item("file-stage", `${word} file`, (cx) => this.act(word.toLowerCase(), { file }, cx), t, { icon: "plus" })] : []),
      this.item("file-revert", "Revert file", (cx) => this.act("revert", { file }, cx), t, { icon: "trash", danger: true }),
      this.item("file-viewed", viewed ? "Mark as unviewed" : "Mark as viewed", (cx) => this.toggleViewed(file, cx), t, { icon: "eye" }),
      ...(file.hunks.length ? [this.item("file-whole", state?.all ? "Show only the changes" : "Show the whole file", (cx) => this.toggleWhole(file, cx), t, { icon: "file" })] : []),
      menuSeparator(t),
      ...(this.on ? [] : [this.item("file-open", "Open in editor", (cx) => this.openInEditor(file.path, null, cx), t, { icon: "ext" })]),
      this.item("file-copy", "Copy path", (cx) => cx.write_to_clipboard(file.path), t, { icon: "copy" }),
    ], t.card);
  }

  // One quiet line in the middle of the panel's body.
  emptyState(t) {
    const words = this.error ?? this.empty ?? (this.loading ? "Loading changes…" : this.root ? NOTHING[this.scope] : "No folder");
    return div().flex_1().min_h(0).flex().items_center().justify_center().p(24).text_center().text_color(t.muted).child(words);
  }

  diffList(t) {
    const rows = this.rows, columns = this.columns(), menuFile = this.menu === "row" ? this.files.find((f) => f.path === this.rowMenu?.path) : null;
    return div().flex_1().min_h(0).relative()
      .id("changes-diff-wrap")
      .on_hover((on, cx) => { if (this.diffHover !== on) { this.diffHover = on; cx.notify(); } })
      .on_mouse_down("left", (e) => this.pressed(e))
      .on_scroll_wheel((e, cx) => this.wheel(e, cx))
      .child(v_virtual_list("changes-diff", rows.length, this.sizes, (i) => rows[i].id, (range) => {
        this.visibleRange = range;
        return rows.slice(range.start, range.end).map((row) => this.drawRow(row, columns, t));
      })
        .track_scroll(this.scroll).on_item_click((id, cx) => this.clickRow(id, cx)).size_full())
      .child(Scrollbar.vertical("changes-diff").viewport_from_layout().absolute().inset_0())
      .when(this.maxScroll > 0 && !this.wrap, (el) => el.child(this.sideways(t)))
      .when(Boolean(menuFile), (el) => el.child(div().absolute().left(this.rowMenu.x).top(this.rowMenu.y).child(this.popover("row", "top_right", div().size(1), () => this.fileMenu(menuFile, t)))));
  }

  sideways(t) {
    const left = this.splitting() ? SPLIT_GUTTER : GUTTER + MARKER, room = this.codeWidth(), width = Math.max(40, room * room / (room + this.maxScroll));
    return div().absolute().bottom(2).left(left + (room - width) * (this.scrollX / this.maxScroll)).w(width).h(6).rounded(3).bg(t.pill_selected);
  }

  composer(t) {
    const { draft } = this;
    return v_flex().flex_none().mx(8).mt(8).p(12).gap(8).rounded(12).bg(t.card)
      .child(div().text_size(12).text_color(t.muted).truncate().child(`${draft.id ? "Edit comment on" : "Comment on"} ${draft.path}:${draft.line}`))
      .child(inputFrame(t, { focused: true }).child(div().flex_1().min_w(0).child(Input.new(this.commentInput).h_full().text_size(13))))
      .child(h_flex().gap(6).items_center()
        .when(Boolean(draft.id), (el) => el.child(button(t, "changes-comment-drop", "Delete", "danger", { small: true, onClick: (_e, cx) => this.dropComment(cx) })))
        .child(div().flex_1())
        .child(button(t, "changes-comment-cancel", "Cancel", "ghost", { small: true, onClick: (_e, cx) => { this.draft = null; this.handle.focus(); cx.notify(); } }))
        .child(button(t, "changes-comment-save", "Comment", "primary", { small: true, onClick: (_e, cx) => this.saveComment(cx) })));
  }

  // One agent in the space: send to it. Several: pick one. None, or sending: say so.
  commentBar(t) {
    const count = this.comments.length, targets = this.targets();
    const quiet = () => h_flex().flex_none().pr(8).gap(6).items_center().text_size(12).text_color(t.muted);
    const pick = () => h_flex().id("changes-send").h(26).pl(11).pr(10).gap(7).flex_none().items_center().rounded(13).cursor_pointer().bg(t.pill).hover((s) => s.bg(t.hover_strong))
      .text_size(12).font_medium().child("Send to agent").child(icon("chevron-down", 12).text_color(t.muted));
    const control = this.sending ? quiet().child(spinner(t, 12)).child("Sending…")
      : !targets.length ? quiet().child("No agent in this space")
      : targets.length === 1 ? button(t, "changes-send", `Send to ${targets[0].program?.name ?? "agent"}`, "primary", { small: true, icon: iconPath("send"), onClick: (_e, cx) => this.sendComments(targets[0], cx) })
        : this.popover("send", "bottom_right", pick(), () => this.menuBox(260, t, [
          menuCaption(t, "Send to agent"),
          ...targets.map((a) => this.item(`send-${a.address}`, a.program?.name ?? a.address, (cx) => this.sendComments(a, cx), t, { glyph: agentLogo(a.program, 18, t), sub: `${a.space_name} · ${a.tab_name}` })),
        ], t.card));
    return h_flex().flex_none().mx(8).mt(8).h(38).pl(14).pr(6).gap(8).items_center().rounded(12).bg(t.card)
      .child(div().flex_1().min_w(0).truncate().text_color(t.text_secondary).child(plural(count, "comment")))
      .child(button(t, "changes-comments-clear", "Clear", "ghost", { small: true, onClick: (_e, cx) => this.clearComments(cx) }))
      .child(control);
  }

  // There's no commit box (HANDOFF 4.7): the panel ends with what's staged.
  changeSummary(t) {
    const staged = this.staged ? `${this.staged} staged` : "Nothing staged";
    return div().flex_none().pt(10).px(18).pb(12).text_size(12).text_color(t.muted).child(`${staged} · ${plural(this.files.length, "file")}`);
  }

  treeRow(row, t) {
    const shell = h_flex().id("row").w_full().h(TREE_ROW).flex_none().pr(8).gap(6).items_center().rounded(8);
    if (row.kind === "dir") return shell.pl(6 + row.depth * 14).text_color(t.text_secondary).hover((s) => s.bg(t.card))
      .child(icon(row.open ? "chevron-down" : "chevron-right", 12).text_color(t.muted)).child(folderIcon(t)).child(div().flex_1().min_w(0).truncate().child(row.name));
    const file = row.file, active = file.path === this.open, tight = this.treeWidth() < TREE_STATS_AT;
    return shell.pl(8 + row.depth * 14).when(active, (el) => el.bg(t.pill)).hover((s) => s.bg(active ? t.pill : t.card)).when(this.isViewed(file), (el) => el.opacity(0.5))
      .child(fileIcon(file.path, t))
      .child(div().flex_1().min_w(0).truncate().when(file.isDeleted, (el) => el.line_through()).child(row.name))
      .when(!tight, (el) => el.child(this.stats(file, t, 11)));
  }

  fileTree(t) {
    const rows = this.treeList ?? [];
    return v_flex().size_full().min_h(0).px(6).text_size(13)
      .child(div().flex_none().px(2).pb(6).child(inputFrame(t, { compact: true })
        .child(icon("search", 16).text_color(t.muted)).child(div().flex_1().min_w(0).child(Input.new(this.filterInput).h_full().text_size(13).text_color(t.foreground)))))
      .child(div().flex_1().min_h(0).relative()
        .child(v_virtual_list("changes-tree", rows.length, TREE_ROW, (i) => rows[i].id, (range) => rows.slice(range.start, range.end).map((row) => this.treeRow(row, t)))
          .track_scroll(this.treeScroll).size_full()
          .on_item_click((id, cx) => {
            const row = rows.find((r) => r.id === id);
            if (!row) return;
            if (row.kind === "file") return this.pickFile(row.file.path, cx);
            if (this.shutDirs.has(row.path)) this.shutDirs.delete(row.path); else this.shutDirs.add(row.path);
            this.buildTree(); cx.notify();
          }))
        .child(Scrollbar.vertical("changes-tree").viewport_from_layout().absolute().inset_0()));
  }

  // Stays in the layout when shut, because a spring only runs on an element that's there; its
  // 6 px stay as the diff's right edge. The tree keeps its width inside, so it slides out
  // rather than squeezing up.
  treePane(t) {
    const shown = this.treeShown(), width = this.treeWidth(), motion = this.treeMoving ? TREE_SPRING : TREE_SNAP;
    return div().id("changes-tree-pane").flex_none().h_full().overflow_hidden().w(shown ? width + 6 : 6).opacity(shown ? 1 : 0).spring("width", motion).spring("opacity", motion)
      .when(shown || Boolean(this.treeMoving), (el) => el.child(div().ml(6).w(width).h_full().child(this.fileTree(t))));
  }

  // The panel draws no card of its own: it sits on the layout's surface.
  render(cx) {
    if (key() !== this.context || (this.behind && this.shown())) this.refresh(cx);
    const rawTheme = theme(), themeKey = JSON.stringify(rawTheme);
    if (themeKey !== this.cachedTheme) {
      this.cachedTheme = themeKey;
      this.cachedLook = look(rawTheme);
      this.cachedTones = this.toned(this.cachedLook);
    }
    const t = this.cachedLook, file = this.currentFile(), hasRows = this.rows.length > 0, one = Boolean(file) && this.oneFile();
    this.tones = this.cachedTones;
    this.paintSome(8);
    if (this.job) this.paintRest(cx);
    const line = (text, color) => div().flex_none().px(4).pt(6).text_size(12).text_color(color).child(text);
    const diff = v_flex().flex_1().min_w(0).min_h(0).h_full()
      .when(one, (el) => el.child(this.fileHeader(file, t)))
      .when(one && this.limited, (el) => el.child(line("Too many files to list them all", t.muted).pt(0).pb(8)))
      .child(hasRows ? this.diffList(t) : this.emptyState(t))
      .when(!one && this.limited, (el) => el.child(line("Too many files to list them all", t.muted)))
      .when(Boolean(this.note), (el) => el.child(line(this.note, t.failed_text)));
    return v_flex().id("changes").size_full().min_h(0).text_color(t.foreground).text_size(13).track_focus(this.handle)
      .on_size_change((size, cx) => this.resized(size, cx))
      .on_key_down((e, cx) => {
        if (e.key !== "escape") return;
        if (this.draft) { this.draft = null; this.handle.focus(); cx.stop_propagation(); cx.notify(); }
      })
      .child(panelHeader(t, "changes", this.scopeControl(t)))
      .child(this.toolbar(t))
      .child(h_flex().flex_1().min_h(0).pl(8).pr(2).child(diff).child(this.treePane(t)))
      .when(Boolean(this.draft), (el) => el.child(this.composer(t)))
      .when(this.comments.length > 0 && !this.draft, (el) => el.child(this.commentBar(t)))
      .child(this.scope === "unstaged" || this.scope === "staged" ? this.changeSummary(t) : div().h(8).flex_none());
  }
}
