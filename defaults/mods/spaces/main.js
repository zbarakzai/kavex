// Workspace spaces: a letter tile per space, worktrees under their checkout, grouped by
// machine when more than one is known. A row only rolls its agents up (the agents list has the
// rest) and the branch is in the Changes panel. Click to switch, right-click for its menu, drag
// to reorder.

import { View, div, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, machines, panes, run, openOverlay, exec, hc, home, props, theme, settings, shared, setShared, watchFolder, window, layout } from "herdr";
import { look, sectionLabel, iconButton, spinner } from "./look.js";
import { railTooltip } from "./tooltip.js";
import { projectOf, rememberProjects, RECENT_PROJECTS } from "./history.js";
import { drawRecentSpaces, recentHistory, RECENT_HEIGHT, RECENT_WIDTH } from "./recent.js";

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => {
  const sidebar = find(layout(), "sidebar");
  return Math.min(sidebar?.size?.px ?? Infinity, sidebar?.max ?? Infinity) < 160;
};

// Where a space is now: its first terminal's live folder, else where it was made.
// `ps`: panes(), read once by the caller (each read copies every pane).
function place(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return ps.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder;
}
// The header's 28 px and the 1 px under it, and the 16 px down to the Agents; on the rail, the
// 6 px over the letters.
const HEADER = 45, RAIL_TOP = 6, TALLEST = 340;
const RECENT_LABEL = "Open recent project";
const ICON = (name) => `mods/workspace-chrome/icons/${name}.svg`;
// The scrollbar's lane (gpui-kit's 16 px track) at the list's right edge. The rows always stop
// short of it, so the bar never covers their right end; the narrow rail keeps the whole width.
const BAR = 16;
const where = (s, ps) => JSON.stringify([s.machine ?? null, place(s, ps)]);
const base = (path) => path.replace(/\/+$/, "").split("/").pop();
// Changes made outside Kavex (an editor's save, a commit in another app): looked
// for this often, in repos the list shows, while the window is in front.
const FALLBACK = 60000;

// What a space's agents add up to: "blocked" if any needs you, else "working" if any works.
// `ps`: panes(), read once by the caller. A tab's status is its most urgent agent's, so a pane's
// own says when a finished one hides a working one beside it.
function rollup(s, ps) {
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  const said = [s.status, ...(s.tabs ?? []).map((c) => c.status), ...ps.filter((p) => tabs.has(p.tab)).map((p) => p.status)];
  return said.includes("blocked") ? "blocked" : said.includes("working") ? "working" : null;
}

export default class Spaces extends View {
  init(_props, cx) {
    this.home = home();
    this.recentMenu = props()?.recent === true;
    if (this.recentMenu) return;
    this.git = {}; // where() -> { name, branch, ahead, behind, repo, linked }, null: not a repo
    this.checked = {}; // where() -> when it was last looked at
    this.unsure = new Set(); // where()s git couldn't answer for (a machine away)
    this.pending = new Set(); // where()s to look at next
    this.busy = {}; // pane -> an agent working or a program in front of its shell
    this.ready = {}; // machine -> its layout was readable at the last look
    this.at = {}; // space -> its where() at the last look
    this.watching = new Set(); // local repos' git folders
    // Spaces made while this runs wait (at most a moment) for their git, so a
    // worktree appears under its repo instead of jumping there.
    this.shown = new Set(spaces().map((s) => s.id));
    this.born = {};
    this.pressed = null;
    this.over = null;
    this.machines = [];
    this.folded = new Set(JSON.parse(localStorage.getItem("machines.folded") ?? "[]"));
    this.remember(spaces(), panes());
    this.refreshMachines(cx);
    cx.timer.every(15000, cx => this.refreshMachines(cx));
    // `git status` walks the whole tree, on another machine a process there:
    // react to model changes in render(), plus a slow fallback timer for outside edits
    // instead of polling 4 times a second while idle.
    this.checkScheduled = false;
    this.birthTimer = false;
    cx.timer?.after?.(0, (cx) => this.checkNew(cx));
    cx.timer.every(15000, (cx) => this.checkNew(cx));
  }

  scheduleCheck(cx) {
    if (!cx?.timer?.after || this.checkScheduled) return;
    this.checkScheduled = true;
    cx.timer.after(0, (cx) => {
      this.checkScheduled = false;
      this.checkNew(cx);
    });
  }

  checkNew(cx, sp = spaces(), ps = panes()) {
    const now = Date.now();
    this.remember(sp, ps);
    let unborn = false;
    for (const s of sp) {
      if (!this.shown.has(s.id)) {
        this.born[s.id] ??= now;
        unborn = true;
      }
    }
    const due = this.due(now, sp, ps);
    if (due.size) this.refreshGit(due, cx);
    if (unborn) {
      cx.notify();
      if (!this.birthTimer && cx?.timer?.after) {
        this.birthTimer = true;
        cx.timer.after(250, (cx) => {
          this.birthTimer = false;
          this.checkNew(cx);
        });
      }
    }
  }

  projects(sp, ps) {
    return sp.map((space) => projectOf(space, place(space, ps), this.home));
  }

  remember(sp, ps) {
    if (!sp.length && !this.lastProjects) return;
    const history = recentHistory();
    const current = this.projects(sp, ps);
    const next = rememberProjects(history, this.lastProjects, current);
    this.lastProjects = current;
    if (next !== history) setShared(RECENT_PROJECTS, next);
  }

  openRecent() {
    this.remember(spaces(), panes());
    openOverlay({ mod: "spaces", kind: "popup", width: RECENT_WIDTH, height: RECENT_HEIGHT, props: { recent: true } });
  }

  // Places whose git could have changed: new ones (a new space, a cd), where a
  // command or an agent's turn just ended (a checkout, a commit, edits), those on
  // a machine that is back, and repos in view whose fallback is due.
  due(now, sp, ps) {
    // Moved there: what it knew of that place may be old.
    const at = {};
    for (const s of sp) at[s.id] = where(s, ps);
    const keys = new Set(Object.values(at).filter((k) => JSON.parse(k)[1]));
    const due = new Set([...keys].filter((k) => !(k in this.git)));
    for (const [id, k] of Object.entries(at)) if (this.at[id] && this.at[id] !== k && keys.has(k)) due.add(k);
    this.at = at;
    const spaceOf = {};
    for (const s of sp) for (const t of s.tabs ?? []) spaceOf[t.id] = s;
    const busy = {};
    for (const p of ps) {
      if (!p.terminal || !spaceOf[p.tab]) continue;
      busy[p.pane] = p.status === "working" || !(p.program?.shell || p.program?.agent);
      if (this.busy[p.pane] && !busy[p.pane]) this.sameRepo(at[spaceOf[p.tab].id], keys).forEach((k) => due.add(k));
    }
    this.busy = busy;
    for (const m of machines()) {
      const ready = m.layout === "ready";
      if (ready && this.ready[m.name] === false) for (const k of keys) if (JSON.parse(k)[0] === m.name) due.add(k);
      this.ready[m.name] = ready;
    }
    if (window().active) {
      for (const k of keys) {
        const asks = this.git[k] || this.unsure.has(k);
        if (asks && !this.folded.has(JSON.parse(k)[0]) && now - (this.checked[k] ?? 0) > FALLBACK) due.add(k);
      }
    }
    return due;
  }

  // `key` and the other places in its repo (a commit there moves their ahead/behind).
  sameRepo(key, keys) {
    const repo = this.git[key]?.repo;
    return [key, ...(repo ? [...keys].filter((k) => this.git[k]?.repo === repo) : [])];
  }

  refreshMachines(cx) {
    cx.spawn(async cx => {
      try {
        const r = await hc(["machine", "ls", "--json"]);
        if (r.code === 0) {
          const next = (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary);
          const encoded = JSON.stringify(next);
          if (encoded !== this.machinesJson) {
            this.machinesJson = encoded;
            this.machines = next;
            cx.notify();
          }
        }
      } catch {}
    });
  }

  // One look at a time, each place once however often it was asked for meanwhile.
  refreshGit(keys, cx) {
    for (const k of keys) this.pending.add(k);
    if (this.refreshing) return;
    this.refreshing = true;
    cx.spawn(async (cx) => {
      while (this.pending.size) {
        const keys = [...this.pending];
        this.pending.clear();
        await Promise.all(keys.map((key) => this.check(key, cx)));
      }
      const used = new Set(Object.values(this.git).filter(Boolean).map((g) => JSON.parse(g.repo)).filter(([on]) => !on).map(([, repo]) => repo));
      for (const repo of this.watching) if (!used.has(repo)) this.watching.delete(repo);
      this.refreshing = false;
      cx.notify();
    });
  }

  // One place's git: branch, ahead/behind, its repo.
  async check(key, cx) {
    const [on, cwd] = JSON.parse(key);
    this.checked[key] = Date.now();
    this.unsure.delete(key);
    try {
      // No optional locks: a status that touched the index would wake the watch again.
      // Writes nothing under .git (index lock, fsmonitor cookie): watch() would wake on it.
      const r = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"], { cwd, on });
      if (r.code !== 0) {
        // Only git's own "no" is remembered as no repo; anything else is asked again.
        if (!/not a git repository/i.test(r.stderr)) this.unsure.add(key);
        this.git[key] = null;
        return;
      }
      // The repo's own .git folder names it; a worktree's top differs from it.
      const parsed = await exec("git", ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"], { cwd, on });
      const [topDir = "", repo = ""] = parsed.stdout.trim().split(/\r?\n/);
      const name = repo.endsWith("/.git") ? base(repo.slice(0, -5)) : base(repo).replace(/\.git$/, "");
      const info = { name, branch: null, ahead: 0, behind: 0, repo: JSON.stringify([on, repo]), linked: repo !== `${topDir}/.git` };
      for (const line of r.stdout.split("\n")) {
        if (line.startsWith("# branch.head ")) info.branch = line.slice(14);
        else if (line.startsWith("# branch.ab ")) {
          const [a, b] = line.slice(12).split(" ");
          info.ahead = Math.abs(parseInt(a, 10)) || 0;
          info.behind = Math.abs(parseInt(b, 10)) || 0;
        }
      }
      this.git[key] = info;
      if (!on) this.watch(repo, cx);
    } catch {
      // Couldn't ask (the machine is away): keep what it showed, look again later.
      this.git[key] ??= null;
      this.unsure.add(key);
    }
  }

  watch(repo, cx) {
    if (this.watching.has(repo)) return;
    this.watching.add(repo);
    cx.spawn(async (cx) => {
      try {
        while (this.watching.has(repo)) {
          await watchFolder(repo);
          const mine = JSON.stringify([null, repo]);
          if (this.watching.has(repo)) this.refreshGit(Object.keys(this.git).filter((k) => this.git[k]?.repo === mine), cx);
        }
      } catch { this.watching.delete(repo); }
    });
  }

  fit(rows, collapsed) {
    const header = collapsed ? RAIL_TOP : HEADER;
    const node = find(layout(), "spaces"), px = Math.min(TALLEST, Math.ceil(rows / settings().zoom) + header);
    if (node && node.size?.px !== px) run("layout.resize", { id: "spaces", px });
  }

  menu(w) {
    // The SidebarMenus board's 230 px. A popup is as tall as its items; height is only the most.
    openOverlay({ mod: "menu", kind: "popup", width: 230, height: 260, props: { tab: "space", target: { id: w.id } } });
  }

  // Spaces in order, each worktree space moved under its main checkout's. `tree`: where a
  // worktree sits in its checkout's block ({ first, last }), null for any other space.
  ordered(ps, sp = spaces()) {
    const ready = (w) => this.shown.has(w.id) || where(w, ps) in this.git || Date.now() - (this.born[w.id] ??= Date.now()) > 1500;
    for (const w of sp) if (!this.shown.has(w.id) && ready(w)) this.shown.add(w.id);
    const list = sp.map((w, i) => ({ w, i, g: this.git[where(w, ps)] ?? null })).filter((r) => this.shown.has(r.w.id));
    const mains = new Set(list.filter((r) => r.g && !r.g.linked).map((r) => r.g.repo));
    const nested = (r) => r.g?.linked && mains.has(r.g.repo);
    const out = [];
    const placed = new Set(); // repos whose worktrees are listed (under the first of its spaces)
    for (const r of list) {
      if (nested(r)) continue;
      out.push({ ...r, tree: null });
      if (!r.g || r.g.linked || placed.has(r.g.repo)) continue;
      placed.add(r.g.repo);
      const kids = list.filter((k) => nested(k) && k.g.repo === r.g.repo);
      kids.forEach((k, n) => out.push({ ...k, tree: { first: n === 0, last: n === kids.length - 1 } }));
    }
    return out;
  }

  // The rows, under a header per machine once one isn't this computer.
  grouped(k, collapsed, sp = spaces(), ps = panes()) {
    const rows = this.ordered(ps, sp);
    if (collapsed) return rows.filter(({ w }) => !this.folded.has(w.machine ?? null)).map((r) => this.compact(r, k, rollup(r.w, ps)));
    const draw = (r) => this.row(r, k, rollup(r.w, ps));
    const remote = [...new Set([...rows.map(r => r.w.machine).filter(Boolean), ...this.machines.map(m => m.name)])].sort();
    const loading = m => {
      const layout = machines().find((x) => x.name === m)?.layout;
      return layout === "loading" || (!layout && this.machines.some((x) => x.name === m && x.state === "connected"))
        || sp.some(s => (s.machine ?? null) === m && !this.shown.has(s.id));
    };
    // Where a row's name starts: its 8 px, the 20 px tile, the 10 px gap.
    const loadingRow = m => h_flex().id(`machine-loading-${m ?? "local"}`).h(28).flex_none().pl(38).items_center()
      .text_size(12).text_color(k.text_faint).child("Loading…");
    if (!remote.length) return loading(null) && !rows.length ? [loadingRow(null)] : rows.map(draw);
    const machineNames = [null, ...remote];
    return machineNames.flatMap((m) => {
      const mine = rows.filter((r) => (r.w.machine ?? null) === m);
      const machine = this.machines.find((x) => x.name === m);
      const connected = !m || machine?.state === "connected";
      const folded = this.folded.has(m);
      const head = h_flex().id(`machine-${m ?? "local"}`).h(28).flex_none().pl(8).gap(10).items_center().text_color(k.muted)
        .cursor_pointer().hover(s => s.text_color(k.foreground))
        .on_click((_e, cx) => {
          folded ? this.folded.delete(m) : this.folded.add(m);
          localStorage.setItem("machines.folded", JSON.stringify([...this.folded]));
          cx.notify();
        })
        .child(h_flex().size(20).flex_none().items_center().justify_center().child(svg(ICON(m ? "heroicons/server-stack" : "kx/monitor")).size(16)))
        .child(div().min_w(0).truncate().child(m ?? "This computer"))
        .when(!connected, el => el.child(div().flex_none().text_size(12).text_color(k.text_faint).child((machine?.state ?? "asleep").replace(/_/g, " "))))
        .child(div().flex_1())
        .child(div().size(6).flex_none().rounded(3).bg(connected ? k.done : k.idle))
        .when(connected, el => el.child(h_flex().id(`machine-add-${m ?? "local"}`).size(26).flex_none().items_center().justify_center().rounded(8)
          .text_color(k.text_secondary).accessibility_label("New space there").hover(s => s.bg(k.card).text_color(k.foreground))
          .on_click((_e, cx) => { cx.stop_propagation(); run("space.new", m ? { machine: m } : {}); })
          .child(svg(ICON("heroicons/plus")).size(16))))
        .child(h_flex().size(22).flex_none().items_center().justify_center().rounded(7).text_color(k.text_secondary)
          .child(svg(ICON(`heroicons/chevron-${folded ? "right" : "down"}`)).size(12).flex_none()));
      const empty = h_flex().id(`machine-new-${m ?? "local"}`).h(28).flex_none().pl(8).pr(12).gap(10).items_center().rounded(9)
        .text_color(k.muted).cursor_pointer().hover(s => s.bg(k.hover).text_color(k.foreground))
        .on_click(() => run("space.new", m ? { machine: m } : {}))
        .child(h_flex().size(20).flex_none().items_center().justify_center().child(svg(ICON("heroicons/plus")).size(16)))
        .child("New space there");
      return [head, ...(folded ? [] : mine.length ? mine.map(draw) : [loading(m) ? loadingRow(m) : empty])];
    });
  }

  // The space's agents in a word: an amber dot if any needs you, else a spinner if any works.
  mark(k, status) {
    if (status === "blocked") return div().size(7).mr(2).flex_none().rounded_full().bg(k.blocked);
    return status === "working" ? spinner(k, 11) : null;
  }

  row({ w, i, tree }, k, status) {
    const on = w.active, mark = this.mark(k, status);
    // A worktree hangs off its checkout's 1 px rail, a short tick to its row; the rail stops at the last one.
    const top = tree?.first ? -4 : -1;
    const line = (el) => tree.last ? el.h(14 - top) : el.bottom(0);
    const body = h_flex().flex_1().min_w(0).h_full().items_center().rounded(9)
      .text_color(on ? k.foreground : k.text_secondary)
      .when(on, (el) => el.bg(k.selected))
      .when(!on, (el) => el.hover((s) => s.bg(k.hover)))
      .when(!tree, (el) => el.pl(8).pr(12).gap(10).child(this.avatar(w, k)))
      .when(Boolean(tree), (el) => el.pl(3).pr(12).gap(8)
        .child(h_flex().size(20).flex_none().items_center().justify_center().text_color(k.muted).child(svg(ICON("branch")).size(16))))
      .child(div().flex_1().min_w(0).truncate().child(w.name))
      .when(Boolean(mark), (el) => el.child(mark));
    return h_flex()
      .relative()
      .id(`space-${w.id}`)
      .h(28)
      .flex_none()
      .when(Boolean(tree), (el) => el.pl(29)
        .child(line(div().absolute().left(17).top(top).w(1).bg(k.rail)))
        .child(div().absolute().left(17).top(14).w(11).h(1).bg(k.rail)))
      .when(this.pressed === i && this.over !== i, (el) => el.opacity(0.5))
      .when(this.pressed !== null && this.over === i && this.pressed !== i, (el) => el.child(
        div().absolute().left(0).right(0).h(2).rounded(1).bg(k.accent)
          .when(this.pressed < i, line => line.bottom(0))
          .when(this.pressed > i, line => line.top(0)),
      ))
      // Rows hear the pointer only while a press is held: every move would otherwise call in here.
      .on_mouse_down("left", (_e, cx) => {
        this.pressed = i;
        this.over = i;
        cx.notify();
      })
      .when(this.pressed !== null, (el) => el.on_mouse_move((_e, cx) => {
        const source = spaces()[this.pressed];
        const over = source && (source.machine ?? null) === (w.machine ?? null) ? i : null;
        if (this.pressed !== null && this.over !== over) {
          this.over = over;
          cx.notify();
        }
      }))
      .on_mouse_up("left", (_e, cx) => {
        const from = this.pressed;
        const over = this.over;
        this.pressed = null;
        this.over = null;
        if (from !== null && over === i && from !== i) run("space.move", { id: spaces()[from].id, index: i + 1 });
        else if (from === i) run("space.select", { id: w.id });
        cx.notify();
      })
      .on_mouse_down("right", () => this.menu(w))
      .child(body);
  }

  // The 20 px letter tile: the pill grey; for the shown space one tone further from the
  // background (lighter on dark, darker on light) with the letter in the foreground.
  avatar(w, k) {
    return h_flex().size(20).flex_none().items_center().justify_center().rounded(7)
      .bg(w.active ? k.pill_selected : k.pill).text_color(w.active ? k.foreground : k.text_secondary)
      .text_size(11).font_semibold().child([...w.name][0]?.toUpperCase() ?? "?");
  }

  // The rail's 32 px space button. Its agents' state is a dot at its corner: amber if any needs you,
  // the foreground white if any works, ringed in the window's color so it reads off the letter.
  compact({ w }, k, status) {
    const id = `space-${w.id}`, name = w.machine ? `${w.name} · ${w.machine}` : w.name;
    const dot = status === "blocked" ? k.blocked : status === "working" ? k.foreground : null;
    const button = h_flex().id(id).size(32).flex_none().relative().items_center().justify_center().rounded(10)
      .accessibility_label(name).cursor_pointer()
      .bg(w.active ? k.pill_selected : k.pill).text_color(w.active ? k.foreground : k.text_secondary)
      .when(!w.active, (el) => el.hover((s) => s.bg(k.hover_strong).text_color(k.foreground)))
      .on_click(() => run("space.select", { id: w.id }))
      .on_mouse_down("right", () => this.menu(w))
      .child(div().flex_none().text_size(15).font_semibold().child([...w.name][0]?.toUpperCase() ?? "?"))
      .when(Boolean(dot), (el) => el.child(div().absolute().bottom(0).right(0).size(10).rounded(5).border_2().border_color(k.canvas).bg(dot)));
    return railTooltip(id, name, button, k);
  }

  render(cx) {
    const sp = spaces(), ps = panes();
    if (this.recentMenu) return drawRecentSpaces(() => this.projects(sp, ps), this.home);
    if (cx) this.scheduleCheck(cx);
    const t = theme(), k = look(t);
    const collapsed = narrow();
    const palette = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
    const ids = new Set(sp.map(p => p.id));
    const savedColors = shared("space.colors") ?? {};
    const kept = Object.fromEntries(Object.entries(savedColors).filter(([id]) => ids.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(savedColors).length;
    for (const p of sp) {
      if (kept[p.id] || p.name === "~") continue;
      const uses = c => Object.values(kept).filter(v => v === c).length;
      kept[p.id] = palette.reduce((best, c) => uses(c) < uses(best) ? c : best);
      changed = true;
    }
    if (changed) setShared("space.colors", kept);
    const newSpace = () => run("space.new");
    // On the rail, "+" ends the letters; beside "Spaces" both buttons say what they do on hover.
    const rows = collapsed
      ? [...this.grouped(k, true, sp, ps), railTooltip("space-new", "New space", iconButton(k, "space-new", ICON("heroicons/plus"), { size: 30, label: "New space", onClick: newSpace }), k)]
      : this.grouped(k, false, sp, ps);
    const header = h_flex().h(28).flex_none().gap(1).items_center()
      .child(div().flex_1().min_w(0).px(9).child(sectionLabel(k, "Spaces")))
      .child(iconButton(k, "space-recent", ICON("heroicons/folder-open"), { size: 26, tooltip: RECENT_LABEL, onClick: () => this.openRecent() }))
      .child(iconButton(k, "space-new", ICON("heroicons/plus"), { size: 26, tooltip: "New space", onClick: newSpace }));
    return v_flex().size_full().min_h(0).text_size(13)
      .when(collapsed, (el) => el.pt(RAIL_TOP))
      .when(!collapsed, (el) => el.pb(16).child(header))
      .child(v_flex().id("space-list").flex_1().min_h(0)
        .when(collapsed, (el) => el.overflow_y_scroll())
        .when(!collapsed, (el) => el.mt(1).overflow_y_scrollbar().mode("always"))
        .on_mouse_up("left", (_e, cx) => { this.pressed = null; cx.notify(); })
        .child(v_flex().id("space-rows").flex_none()
          .when(collapsed, (el) => el.gap(6).items_center())
          .when(!collapsed, (el) => el.gap(1).pr(BAR))
          .on_size_change((size) => this.fit(size.height, collapsed)).children(rows)));
  }
}
