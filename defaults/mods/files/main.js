// A lazy file browser for the focused pane's folder, with bounded read-only previews, Markdown
// rendered or raw. Right-click opens `file-menu`, whose rows come back here as commands. With props
// { file, on } it's a pane or tab showing that one file. `file.preview` asks through shared
// "files.open": a file a terminal or agent named.
import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex, Editor, InputState, Input } from "gpui-base";
import * as ui from "gpui-base";
import { spaces, panes, focused, terminals, exec, readTextFile, watchFolder, theme, window, props, run, notify, openOverlay, nextCommand, shared, setShared, layout } from "herdr";
import * as fs from "fs/promises";
import { look, MONO } from "./look.js";
import { fileIcon, folderIcon } from "./file-icons.js";
import { panelHeader } from "./panel.js";
import { baseName, parentOf, native, quoted, badName, create, move, trash, reveal, cd, WASTE } from "./ops.js";
import { isMarkdown, isAbsolute, forwardSlashes, tidy, linkTarget } from "./markdown.js";
import { Reader, rememberedMode, codeState, iconButton } from "./reader.js";

function location() {
  const space = spaces().find(s => s.active), f = focused();
  const pane = f?.pane ? panes().find(p => p.pane === f.pane) : null;
  const on = f?.pane === null ? (f.terminal?.includes("/") ? f.terminal.split("/")[0] : null) : space?.machine ?? null;
  return { cwd: pane?.cwd || f?.cwd || space?.folder, on, space: space?.id };
}
const key = () => JSON.stringify(location());
const isHtml = (path) => /\.(?:html?|xhtml)$/i.test(path ?? "");
const findNode = (node, id) => { if (!node || typeof node !== "object") return null; if (node.id === id) return node; for (const child of node.children ?? []) { const hit = findNode(child, id); if (hit) return hit; } return null; };
const PER_FOLDER = 500, TOTAL = 5000;
// No watching another machine's folders: an open file there is read this often.
const RECHECK_REMOTE = 10000;

const slash = (path) => (path ? path.replaceAll("\\", "/") : "");

function sameEntries(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i].name !== b[i].name || a[i].dir !== b[i].dir) return false;
  return true;
}

function sameMarks(a, b) {
  const ka = Object.keys(a), kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  for (let i = 0; i < ka.length; i++) if (a[ka[i]] !== b[ka[i]]) return false;
  return true;
}

// Local git root lookup via fs.readdir: avoids spawning `git rev-parse` on every refresh.
// Returns string root if found as a regular `.git` dir, null if definitely not a git repo,
// or undefined if indeterminate (worktree `.git` file or outside fs read roots).
async function findLocalGitRoot(cwd) {
  let dir = slash(cwd).replace(/\/+$/, "");
  if (!dir) return null;
  for (let depth = 0; depth < 64; depth++) {
    let found;
    try { found = await fs.readdir(dir, { withFileTypes: true }); }
    catch { return undefined; }
    const git = found.find(e => e.name === ".git");
    if (git) return git.isDirectory() ? dir : undefined;
    const at = dir.lastIndexOf("/");
    if (at <= 0 || (at === 2 && dir[1] === ":")) return null;
    dir = dir.slice(0, at);
  }
  return undefined;
}

async function directory(path, on) {
  if (!on) {
    // The app's own reader costs zero processes on every OS, stopping only outside read roots.
    try {
      const found = await fs.readdir(path, { withFileTypes: true });
      return found.filter(e => e.name !== ".git").slice(0, 501).map(e => ({ name: e.name, dir: e.isDirectory() }));
    } catch {}
    if (window()?.platform === "windows") {
      const r = await exec("powershell", ["-NoProfile", "-Command", "& { param($p) @(Get-ChildItem -LiteralPath $p -Force -ErrorAction Stop | Where-Object Name -ne '.git' | Select-Object -First 501 | ForEach-Object { @{ name=$_.Name; dir=($_.PSIsContainer -and -not ($_.Attributes -band [IO.FileAttributes]::ReparsePoint)) } }) | ConvertTo-Json -Compress } '" + path.replace(/['\u2018\u2019\u201a\u201b]/g, "$&$&") + "'"]);
      if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
      const result = JSON.parse(r.stdout || "[]");
      return Array.isArray(result) ? result : [result];
    }
  }
  const script = 'n=0; for p in "$1"/* "$1"/.[!.]* "$1"/..?*; do [ -e "$p" ] || [ -L "$p" ] || continue; name=${p##*/}; [ "$name" = .git ] && continue; if [ -d "$p" ] && [ ! -L "$p" ]; then kind=d; else kind=f; fi; printf "%s\\0%s\\0" "$kind" "$name"; n=$((n+1)); [ "$n" -gt 500 ] && break; done; test -d "$1"';
  const r = await exec("sh", ["-c", script, "files", path], { on });
  if (r.code !== 0) throw new Error(r.stderr || "Cannot list this folder");
  const fields = r.stdout.split("\0"), out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ name: fields[i + 1], dir: fields[i] === "d" });
  return out;
}

export default class Files extends View {
  init(_props, cx) {
    this.saved = new Map();
    this.entries = new Map(); this.folders = new Set(); this.pending = new Set(); this.marks = {};
    this.gitRoots = new Map(); this.marksGen = 0; this.lastPoll = Date.now();
    this.cachedTheme = null; this.cachedLook = null; this.rowRightAt = 0;
    this.scroll = typeof ui !== "undefined" && typeof ui.VirtualListScrollHandle?.new === "function" ? ui.VirtualListScrollHandle.new() : null;
    this.trail = [];
    const { file, on } = props() ?? {};
    if (file) {
      this.pinned = true; this.root = parentOf(file); this.on = on ?? null; this.context = {};
      this.show(baseName(file), cx);
      if (this.on) cx.timer.every(RECHECK_REMOTE, cx => this.reload(cx));
      return;
    }
    this.refresh(cx);
    cx.timer.every(10000, cx => {
      if (this.watched && Date.now() - this.lastPoll < 60000) return;
      this.refresh(cx);
    });
    cx.spawn(async cx => {
      for (;;) {
        const name = await nextCommand();
        try { await this.command(name, cx); }
        catch (e) { notify({ title: "Files", body: e.message ?? String(e), level: "error" }); }
        cx.notify();
      }
    });
  }

  shown() {
    if (this.pinned || props()?.overlay || panes().some(p => p.mod === "files")) return true;
    if (typeof layout !== "function") return true;
    const root = layout(), panel = findNode(root, "panel"), body = findNode(root, "panel-body");
    return !panel || (!panel.hidden && body?.active === "files");
  }

  watch(root, cx) {
    if (this.on || this.watched === root) return;
    this.watched = root;
    const context = this.context;
    cx.spawn(async cx => {
      try {
        while (this.context === context) {
          await watchFolder(root);
          if (!this.current(context)) continue;
          if (this.shown()) this.refresh(cx);
          else if (!this.behind) { this.behind = true; cx.notify(); }
        }
      } catch { if (this.context === context) this.watched = null; }
    });
  }

  current(context) {
    return this.context === context && (this.pinned || key() === context.key);
  }

  async loadFolder(path, context) {
    const { on, cwd: root } = context;
    const entries = await directory(path ? `${root}/${path}` : root, on);
    if (!this.current(context) || (path && !this.folders.has(path))) return;
    const used = [...this.entries.entries()].filter(([p]) => p !== path && (!p || this.folders.has(p))).reduce((n, [, e]) => n + e.length, 0);
    this.entries.set(path, entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name)));
    if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
  }

  refresh(cx) {
    const { cwd, on } = location(), next = key();
    this.reload(cx);
    if (next !== this.context?.key) {
      if (this.context) this.saved.set(this.context.key, { folders: this.folders, shown: this.shownFile() });
      const saved = this.saved.get(next);
      this.context = { key: next, cwd, on }; this.root = cwd; this.on = on; this.entries = new Map(); this.folders = new Set(saved?.folders);
      this.pending = new Set(); this.marks = {}; this.show(null); this.watched = null; this.error = null; this.limited = false;
      this.edit = null; this.target = null; this.trail = [];
      this.loading = false; this.marksLoading = false; this.marksAgain = false; this.marksGen++;
      if (saved?.shown.file) this.reopen(saved.shown, cx);
    }
    if (!cwd || this.loading) return;
    if (!this.pinned && !this.shown()) {
      if (!this.behind) { this.behind = true; cx.notify(); }
      return;
    }
    this.behind = false;
    this.lastPoll = Date.now();
    const context = this.context, firstLoad = !this.entries.has("");
    this.loading = true;
    const prevLimited = this.limited;
    this.limited = false;
    // Show directory entries immediately without waiting on git; git status marks stream in beside it.
    cx.spawn(async cx => {
      let changed = false;
      try {
        const paths = ["", ...this.folders];
        const listed = await Promise.all(paths.map(path => directory(path ? `${cwd}/${path}` : cwd, on)));
        if (!this.current(context)) return;
        for (let i = 0; i < paths.length; i++) {
          const path = paths[i], entries = listed[i];
          if (path && !this.folders.has(path)) continue;
          const used = [...this.entries.entries()].filter(([p]) => p !== path && (!p || this.folders.has(p))).reduce((n, [, e]) => n + e.length, 0);
          const next = entries.slice(0, Math.max(0, Math.min(PER_FOLDER, TOTAL - used))).sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
          if (!sameEntries(this.entries.get(path), next)) { this.entries.set(path, next); changed = true; }
          if (entries.length > PER_FOLDER || used + entries.length > TOTAL) this.limited = true;
        }
        if (this.error !== null || this.limited !== prevLimited) changed = true;
        this.error = null;
        this.watch(cwd, cx);
      } catch (e) { if (this.current(context)) { this.error = String(e); changed = true; } }
      finally {
        if (this.context === context) this.loading = false;
        if (changed || firstLoad) cx.notify();
      }
    });
    this.refreshMarks(context, cx);
  }

  refreshMarks(context, cx) {
    if (this.marksLoading) { this.marksAgain = true; return; }
    this.marksLoading = true;
    const { cwd, on } = context, gen = ++this.marksGen;
    const cacheKey = `${on ?? ""}\0${cwd}`;
    cx.spawn(async cx => {
      try {
        let top = this.gitRoots.has(cacheKey) ? this.gitRoots.get(cacheKey) : undefined;
        if (top === undefined && !on) {
          top = await findLocalGitRoot(cwd);
          if (top) this.gitRoots.set(cacheKey, top);
        }
        if (!this.current(context) || gen !== this.marksGen) return;
        const marks = {};
        if (top === null) {
          if (!sameMarks(this.marks, marks)) { this.marks = marks; cx.notify(); }
          return;
        }
        // Writes nothing under .git (index lock, fsmonitor cookie): the folder watch would refresh again.
        const statusCmd = exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=normal"], { cwd, on }).catch(() => null);
        const [status, foundTop] = top !== undefined
          ? [await statusCmd, top]
          : await Promise.all([
            statusCmd,
            exec("git", ["rev-parse", "--show-toplevel"], { cwd, on }).then(r => (r.code === 0 ? slash(r.stdout.trim()) : null)).catch(() => null),
          ]);
        if (!this.current(context) || gen !== this.marksGen) return;
        if (status?.code !== 0) this.gitRoots.delete(cacheKey);
        else if (top === undefined && foundTop) this.gitRoots.set(cacheKey, foundTop);
        if (foundTop && status?.code === 0) {
          for (const entry of status.stdout.split("\0").filter(Boolean).slice(0, TOTAL)) {
            const xy = entry.slice(0, 2);
            // A new folder comes as one entry, `name/`: its row takes the letter.
            marks[`${foundTop}/${entry.slice(3).replace(/\/$/, "")}`] = xy === "??" || xy.includes("A") ? "A" : xy.includes("U") ? "U" : xy.includes("D") ? "D" : "M";
          }
        }
        if (!sameMarks(this.marks, marks)) { this.marks = marks; cx.notify(); }
      } finally {
        if (gen !== this.marksGen) return;
        this.marksLoading = false;
        if (this.marksAgain && this.current(context) && this.shown()) {
          this.marksAgain = false;
          this.refreshMarks(context, cx);
        } else {
          this.marksAgain = false;
        }
      }
    });
  }

  // Opens a folder and, as the tree joins a folder holding only one folder, any such below it.
  async open(path, context) {
    await this.loadFolder(path, context);
    const inside = this.entries.get(path);
    if (inside?.length !== 1 || !inside[0].dir || !this.folders.has(path)) return;
    const next = `${path}/${inside[0].name}`;
    this.folders.add(next);
    await this.open(next, context);
  }

  toggle(path, cx) {
    if (this.folders.has(path)) {
      for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) this.folders.delete(folder);
    } else {
      this.folders.add(path);
      if (!this.pending.has(path)) {
        const context = this.context;
        this.pending.add(path);
        cx.spawn(async cx => {
          try { await this.open(path, context); }
          catch (e) { if (this.current(context)) this.error = String(e); }
          finally { if (this.context === context) this.pending.delete(path); cx.notify(); }
        });
      }
    }
    cx.notify();
  }

  shownFile() { return { file: this.file, on: this.fileOn }; }

  reopen({ file, on }, cx) { this.show(file, cx, { on }); }

  closeFile() {
    this.code?.release(); this.reader?.release();
    this.code = null; this.reader = null;
  }

  // `file` runs from the folder shown, or is absolute when it's from anywhere else.
  get elsewhere() { return isAbsolute(this.file); }

  show(path, cx, { on = this.on, mode = rememberedMode(), anchor } = {}) {
    if (path && path === this.file && this.reader) {
      this.reader.setMode(mode);
      if (anchor) this.reader.jump(anchor, cx);
      return this.reload(cx);
    }
    this.closeFile(); this.file = path; this.fileOn = on; this.fileError = null;
    if (!path || !cx) return;
    const context = this.context, full = this.full(path);
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(full, { on });
        if (this.file !== path || !this.current(context)) return;
        if (text === null) { this.fileError = "This file is no longer available"; return; }
        if (text.includes("\0")) { this.fileError = "Binary file · no text preview"; return; }
        if (!isMarkdown(path)) { this.code = codeState(path, text); return; }
        this.reader = new Reader({ path, text, mode, folder: on ? undefined : parentOf(full), onLink: (url, cx) => this.follow(url, cx) });
        if (anchor) this.reader.jump(anchor, cx);
        if (!on && (this.pinned || this.elsewhere)) this.watchFile(parentOf(full), cx);
      } catch { if (this.file === path && this.current(context)) this.fileError = "Cannot preview this file (binary, too large, or unreadable)"; }
      finally { cx.notify(); }
    });
  }

  watchFile(folder, cx) {
    const reader = this.reader;
    cx.spawn(async cx => {
      try { while (this.reader === reader) { await watchFolder(folder); this.reload(cx); } }
      catch {}
    });
  }

  // A document someone is reading follows its file, and they keep their place in it. A change
  // that lands mid-read is read again: nothing else would ever pick it up.
  reload(cx) {
    const reader = this.reader;
    if (!reader) return;
    if (this.reloading) { this.reloadAgain = true; return; }
    this.reloading = true;
    const path = this.file;
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(this.full(path), { on: this.fileOn });
        if (reader === this.reader && text !== null && !text.includes("\0")) reader.update(text, cx);
      } catch {}
      finally {
        this.reloading = false;
        if (this.reloadAgain) { this.reloadAgain = false; this.reload(cx); }
      }
    });
  }

  inside(path) {
    const root = forwardSlashes(this.root), file = forwardSlashes(path);
    return root && file.startsWith(`${root}/`) ? file.slice(root.length + 1) : file;
  }

  // What `file.preview` asked for: a file named from outside, maybe outside the folder shown.
  openAsked(ask, cx) {
    setShared("files.open", null);
    this.trail = [];
    this.show(this.inside(ask.file), cx, { on: ask.on ?? this.on, mode: "preview" });
  }

  back(cx) {
    const last = this.trail.pop();
    if (last) this.reopen(last, cx);
    else this.show(null);
    cx.notify();
  }

  follow(url, cx) {
    const here = tidy(this.full(this.file)), to = linkTarget(url, parentOf(here));
    if (to.web) return cx.open_url(to.web);
    if (to.other) return notify({ title: "Files", body: `Can't open ${to.other} from here`, level: "error" });
    if (to.file && to.file !== here) {
      this.trail.push(this.shownFile());
      this.show(this.inside(to.file), cx, { on: this.fileOn, anchor: to.anchor });
    } else if (to.anchor) this.reader?.jump(to.anchor, cx);
  }

  full(path) { return path ? (isAbsolute(path) ? path : `${this.root}/${path}`) : this.root; }

  menu(path, dir, cx) {
    this.target = { path, dir, context: this.context, at: Date.now() };
    openOverlay({ mod: "file-menu", kind: "popup", width: 250, height: 440, props: { from: "files", dir, root: !path, local: !this.on, html: !dir && isHtml(path) } });
    cx.notify();
  }

  menuOpen(path) {
    if (this.target?.path !== path) return false;
    const shut = shared("popup.closed");
    return !(shut?.from === "files" && shut.at >= this.target.at);
  }

  async command(name, cx) {
    const target = this.target;
    if (!target || target.context !== this.context) return;
    const { path, dir } = target, full = this.full(path), on = this.on, space = location().space;
    const terminal = terminals().find(t => t.address === focused()?.terminal);
    const file = { file: full, on };
    switch (name) {
      case "new": return this.begin({ kind: "new", folder: path }, "", cx);
      case "new_folder": return dir && this.begin({ kind: "new", folder: path, dir: true }, "", cx);
      case "rename": return this.begin({ kind: "rename", path, dir }, baseName(path), cx);
      case "delete": return this.ask(target);
      case "remove": return this.remove(target, cx);
      case "cd": return terminal && cd(terminal.address, full, on);
      case "browser": return !dir && !on && isHtml(path) && run("browser.open", { file: full });
      case "tab": return dir ? run("tab.new", { space, folder: full }) : run("tab.new", { space, name: baseName(path), mod: "files", props: file });
      case "pane": return run("pane.split", { direction: "right", mod: "files", props: file });
      case "reveal": return reveal(full);
      case "attach": return terminal && this.attach(terminal, target, cx);
      case "copy": return cx.write_to_clipboard(native(full, on));
      case "relative": return cx.write_to_clipboard(native(path, on));
    }
  }

  // Mods can only put text in a terminal, unsubmitted, by pasting. What was copied comes back
  // after, unless it wasn't text: the clipboard can't be read as anything else.
  attach(terminal, { path, dir }, cx) {
    const text = terminal.program?.agent ? `@${path || "."}${dir && path ? "/" : ""} ` : `${quoted(this.full(path), this.on)} `;
    const kept = cx.read_from_clipboard();
    cx.write_to_clipboard(text);
    run("terminal.paste");
    this.focusTerminal();
    if (kept !== undefined) cx.timer.after(300, cx => cx.write_to_clipboard(kept));
  }

  focusTerminal() {
    const f = focused();
    if (f?.pane) run("pane.focus", { pane: f.pane });
    else if (f?.terminal) run("pane.focus", { terminal: f.terminal });
  }

  ask({ path, dir }) {
    const inside = dir ? " and everything in it" : "";
    const detail = this.on ? `Deletes ${baseName(path)}${inside} from ${this.on} for good. This can't be undone.` : `Moves ${baseName(path)}${inside} to the ${WASTE()}.`;
    openOverlay({ mod: "confirm", kind: "dialog", width: 400, height: 200, props: { title: `Delete ${baseName(path)}?`, detail, command: { name: "files.remove" } } });
  }

  async remove({ path, context }, cx) {
    if (!path) return;
    await trash(this.full(path), this.on);
    for (const folder of [...this.folders]) if (folder === path || folder.startsWith(path + "/")) this.folders.delete(folder);
    await this.settle(parentOf(path), context, cx);
  }

  async settle(folder, context, cx) {
    await this.loadFolder(folder, context);
    if (this.current(context)) this.refresh(cx);
  }

  begin(edit, value, cx) {
    this.edit = edit; this.editError = null;
    if (edit.folder && !this.folders.has(edit.folder)) this.toggle(edit.folder, cx);
    this.input = InputState.new({ value, placeholder: edit.kind === "new" ? (edit.dir ? "Name this folder" : "Name this file") : "" });
    const stem = edit.dir ? -1 : value.lastIndexOf(".");
    if (value) this.input.set_selected_range({ start: 0, end: stem > 0 ? stem : value.length });
    this.input.on("change", (_e, cx) => { this.editError = null; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.commit(cx));
    this.input.focus();
    cx.timer.after(250, () => { if (this.edit === edit) this.input.focus(); });
  }

  finish(cx, back = true) {
    this.edit = null; this.input = null; this.editError = null;
    if (back) this.focusTerminal();
    cx.notify();
  }

  commit(cx) {
    const edit = this.edit, adding = edit.kind === "new", typed = this.input.value().trim();
    // New folders accept either separator; tree paths always use forward slashes.
    const name = adding && edit.dir ? typed.replaceAll("\\", "/") : typed;
    if (edit.busy) return;
    if (!adding && name === baseName(edit.path)) return this.finish(cx);
    this.editError = badName(name, adding);
    if (this.editError) return cx.notify();
    const folder = adding ? edit.folder : parentOf(edit.path), to = folder ? `${folder}/${name}` : name;
    const context = this.context;
    edit.busy = true;
    cx.spawn(async cx => {
      try {
        if (adding) {
          await create(this.full(to), this.on, edit.dir);
          if (edit.dir && this.current(context)) for (let path = to; path; path = parentOf(path)) this.folders.add(path);
        }
        else { await move(this.full(edit.path), this.full(to), this.on); this.moved(edit.path, to); }
        if (this.edit === edit) this.finish(cx);
        await this.settle(folder, context, cx);
      } catch (e) {
        if (this.edit === edit) this.editError = e.message ?? String(e);
      } finally { edit.busy = false; cx.notify(); }
    });
  }

  moved(from, to) {
    const swap = p => (p === from ? to : p.startsWith(from + "/") ? to + p.slice(from.length) : p);
    this.folders = new Set([...this.folders].map(swap));
    this.entries = new Map([...this.entries].map(([p, list]) => [swap(p), list]));
  }

  // The name editor sits where the row was: its icon in the icons' column, the field after it.
  draft(depth, icon, out, t) {
    const fail = t.failed_text ?? t.failed;
    out.push(h_flex().id("files-edit").h(28).flex_none().pl(30 + depth * 14).pr(6).gap(8).items_center()
      .on_key_down((e, cx) => { if (e.key === "escape") { cx.stop_propagation(); this.finish(cx); } })
      .on_mouse_down_out((_e, cx) => this.finish(cx, false))
      .child(icon)
      .child(Input.new(this.input).flex_1().min_w(0).h(24).px(8).rounded(8).border_1().border_color(this.editError ? t.failed : t.accent).bg(t.well).text_size(13).text_color(t.foreground)));
    if (this.editError) out.push(div().flex_none().pl(54 + depth * 14).pr(8).pt(2).pb(4).text_size(12).text_color(fail).child(this.editError));
  }

  // A git letter: added, removed (or in conflict), else modified.
  mark(mark, t) {
    return div().flex_none().font_family(MONO).text_size(11).font_semibold().text_color(mark === "A" ? t.added : mark === "D" || mark === "U" ? t.removed : t.ansi3).child(mark);
  }

  rows(prefix, depth, out, t) {
    if (out.length >= TOTAL || depth > 40) return out;
    if (!prefix && this.edit?.folder === "") this.newEntry(depth, out, t);
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      let last = path, label = entry.name;
      const chain = [path];
      for (;;) {
        const inside = this.folders.has(last) ? this.entries.get(last) : null;
        if (inside?.length !== 1 || !inside[0].dir) break;
        last = `${last}/${inside[0].name}`; label += ` / ${inside[0].name}`;
        chain.push(last);
      }
      const shown = entry.dir ? last : path, chevron = () => svg(`mods/workspace-chrome/icons/heroicons/chevron-${open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.muted);
      if (this.edit?.path === shown) {
        this.draft(depth, entry.dir ? folderIcon(t) : fileIcon(entry.name, t), out, t);
        if (entry.dir && open) this.rows(last, depth + 1, out, t);
        continue;
      }
      const mark = this.marks[`${slash(this.root)}/${path}`], held = this.menuOpen(shown);
      const row = h_flex().id(`file-${path}`).h(28).flex_none().pl(10 + depth * 14).pr(10).gap(8).items_center().rounded(9).cursor_pointer().hover(s => s.bg(held ? t.pill : t.card)).text_size(13)
        .when(held, el => el.bg(t.pill))
        .on_click((_e, cx) => { if (entry.dir) return this.toggle(path, cx); this.trail = []; this.show(path, cx); })
        .on_mouse_down("right", (_e, cx) => { cx.stop_propagation(); this.menu(shown, entry.dir, cx); })
        .when(!this.on, el => el.drag_paths(`${this.root}/${path}`));
      out.push((entry.dir
        ? row.text_color(t.foreground).child(chevron()).child(folderIcon(t)).child(div().flex_1().min_w(0).truncate().child(label))
        : row.text_color(t.foreground).child(div().w(12).flex_none()).child(fileIcon(entry.name, t)).child(div().flex_1().min_w(0).truncate().child(entry.name)))
        .when(Boolean(mark), el => el.child(this.mark(mark, t))));
      if (entry.dir && open) {
        if (chain.includes(this.edit?.folder)) this.newEntry(depth + 1, out, t);
        this.rows(last, depth + 1, out, t);
      }
    }
    return out;
  }

  newEntry(depth, out, t) {
    this.draft(depth, this.edit.dir ? folderIcon(t) : fileIcon("", t), out, t);
  }

  title(t) {
    const file = this.file ?? "", folder = this.elsewhere ? "" : parentOf(file);
    return h_flex().flex_1().min_w(0).overflow_hidden().items_center().text_size(13)
      .when(Boolean(folder), el => el.child(div().min_w(0).truncate().text_color(t.muted).child(`${folder}/`)))
      .child(div().flex_none().font_medium().text_color(t.foreground).child(baseName(file)));
  }

  viewer(t) {
    if (this.reader) return this.reader.body(t);
    if (this.code) return Editor.new(this.code).flex_1().min_h(0);
    return div().px(22).py(12).text_size(13).text_color(t.muted).child(this.fileError || "Loading file…");
  }

  // The open file's header: back (unless it's the pane's own file), its icon and name, the reader's tools.
  fileBar(t) {
    const back = !this.pinned || this.trail.length > 0;
    return h_flex().flex_none().when(this.pinned, el => el.pt(10)).pl(back ? 10 : 16).pr(10).pb(8).gap(6).items_center()
      .when(back, el => el.child(iconButton("files-back", "heroicons/chevron-left", t).on_click((_e, cx) => this.back(cx))))
      .child(fileIcon(this.file ?? "", t))
      .child(this.title(t).ml(2))
      .when(Boolean(this.reader), el => el.child(this.reader.tools(t)));
  }

  flatItems(prefix, depth, out) {
    if (out.length >= TOTAL || depth > 40) return out;
    for (const entry of this.entries.get(prefix) ?? []) {
      if (out.length >= TOTAL) break;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name, open = this.folders.has(path);
      let last = path, label = entry.name;
      for (;;) {
        const inside = this.folders.has(last) ? this.entries.get(last) : null;
        if (inside?.length !== 1 || !inside[0].dir) break;
        last = `${last}/${inside[0].name}`; label += ` / ${inside[0].name}`;
      }
      const shown = entry.dir ? last : path;
      out.push({ path, shown, label, name: entry.name, dir: entry.dir, depth, open });
      if (entry.dir && open) this.flatItems(last, depth + 1, out);
    }
    return out;
  }

  treeRow(item, t) {
    const mark = this.marks[`${slash(this.root)}/${item.path}`], held = this.menuOpen(item.shown);
    const chevron = () => svg(`mods/workspace-chrome/icons/heroicons/chevron-${item.open ? "down" : "right"}.svg`).size(12).flex_none().text_color(t.muted);
    const row = h_flex().id(`file-${item.path}`).w_full().h(28).flex_none().pl(10 + item.depth * 14).pr(10).gap(8).items_center().rounded(9).cursor_pointer().hover(s => s.bg(held ? t.pill : t.card)).text_size(13)
      .when(held, el => el.bg(t.pill))
      .when(!this.on, el => el.drag_paths(`${this.root}/${item.path}`));
    return div().w_full().h(29).pb(1).child((item.dir
      ? row.text_color(t.foreground).child(chevron()).child(folderIcon(t)).child(div().flex_1().min_w(0).truncate().child(item.label))
      : row.text_color(t.foreground).child(div().w(12).flex_none()).child(fileIcon(item.name, t)).child(div().flex_1().min_w(0).truncate().child(item.name)))
      .when(Boolean(mark), el => el.child(this.mark(mark, t))));
  }

  tree(t) {
    const quiet = Boolean(this.error) || !this.entries.get("")?.length;
    if (!this.edit && !quiet && typeof ui !== "undefined" && typeof ui.v_virtual_list === "function" && this.scroll) {
      const items = this.flatItems("", 0, []);
      const byPath = new Map(items.map(item => [item.path, item]));
      return v_flex().id("files-tree").flex_1().min_h(0).px(8).pb(8)
        .when(Boolean(this.root), el => el.on_mouse_down("right", (_e, cx) => {
          if (Date.now() - this.rowRightAt < 50) return;
          this.menu("", true, cx);
        }))
        .child(div().flex_1().min_h(0).relative()
          .child(ui.v_virtual_list("files-tree", items.length, 29, i => items[i].path, range => items.slice(range.start, range.end).map(item => this.treeRow(item, t)))
            .track_scroll(this.scroll).size_full()
            .on_item_click((path, cx) => {
              const item = byPath.get(path);
              if (!item) return;
              if (item.dir) return this.toggle(item.path, cx);
              this.trail = []; this.show(item.path, cx);
            })
            .on_item_secondary_click((path, _e, cx) => {
              const item = byPath.get(path);
              if (!item) return;
              this.rowRightAt = Date.now();
              cx.stop_propagation();
              this.menu(item.shown, item.dir, cx);
            }))
          .child(ui.Scrollbar.vertical("files-tree").viewport_from_layout().absolute().inset_0()))
        .when(this.limited, el => el.child(div().pt(10).px(10).pb(4).text_size(12).text_color(t.muted).child("File list limited to 500 entries per folder and 5,000 total")));
    }
    return v_flex().id("files-tree").flex_1().min_h(0).overflow_y_scrollbar().px(8).pb(8).gap(1)
      .when(Boolean(this.root), el => el.on_mouse_down("right", (_e, cx) => this.menu("", true, cx)))
      .children(this.rows("", 0, [], t))
      .when(quiet, el => el.child(div().px(10).py(8).text_size(13).text_color(this.error ? (t.failed_text ?? t.failed) : t.muted).child(this.error || (this.loading ? "Loading files…" : this.root ? "No files" : "No folder"))))
      .when(this.limited, el => el.child(div().pt(10).px(10).pb(4).text_size(12).text_color(t.muted).child("File list limited to 500 entries per folder and 5,000 total")));
  }

  // The panel draws no card of its own: it sits on the layout's surface.
  render(cx) {
    if (!this.pinned && (key() !== this.context?.key || (this.behind && this.shown()))) this.refresh(cx);
    const ask = this.pinned ? null : shared("files.open");
    if (ask?.file) this.openAsked(ask, cx);
    const rawTheme = theme(), themeKey = JSON.stringify(rawTheme);
    if (themeKey !== this.cachedTheme) {
      this.cachedTheme = themeKey;
      this.cachedLook = look(rawTheme);
    }
    const t = this.cachedLook;
    const body = v_flex().id("files-card").flex_1().min_w(0).min_h(0).h_full()
      .when(Boolean(this.reader), el => el.on_key_down((e, cx) => this.reader?.key(e, cx)))
      .when(Boolean(this.file), el => el.child(this.fileBar(t)).child(this.viewer(t)))
      .when(!this.file, el => el.child(this.tree(t)));
    if (this.pinned) return body.size_full().text_color(t.foreground).text_size(13);
    return v_flex().id("files").size_full().min_h(0).text_color(t.foreground).text_size(13)
      .child(panelHeader(t, "files"))
      .child(body);
  }
}
