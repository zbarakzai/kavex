import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, props, window, shared, setShared, updates, layout, spaces, terminals, focused, openOverlay, closeOverlay, settings, nextCommand } from "herdr";
import { allowOpencode, checkUsage, EVERY, nearLimit, POPOVER_HEIGHT, POPOVER_WIDTH, usageOff } from "./checks.js";
import { SKILLS_EVERY } from "./usage-meta.js";
import { look, iconButton, menuItem, kx } from "./look.js";
import { tooltip, railTooltip } from "./tooltip.js";
import { SETTLE_MS, SIDEBAR_MIN, SIDEBAR_RAIL, snapTarget } from "./snap.js";

// Load skills updater lazily so startup (and the brand row) skips parsing 30 KB
// of skills catalog/install code until the first background check runs.
let skillsMod = null, skillsLoading = null;
function runSkills(fn) {
  if (skillsMod) return fn(skillsMod);
  if (!skillsLoading) skillsLoading = import("./skills.js").then((m) => (skillsMod = m));
  return skillsLoading.then(fn);
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

const ICON = (name) => `mods/workspace-chrome/icons/${name}.svg`;
const FOOTER_MENU = "workspace-actions";
// The menu: 220 px wide, 6 px padding, 30 px rows.
const MENU_WIDTH = 220, MENU_ROW = 30, MENU_PAD = 6;
// The footer block in the shipped layout: 38 px, or on the rail two 30 px buttons 6 px apart over
// 6 px, as the Rail board spaces its items.
const FOOTER_BLOCK = "sidebar-footer", FOOTER_PX = 38, FOOTER_RAIL_PX = 30 + 6 + 30 + 6;
// System and Keep awake are menu items only on the rail, which has no room for their buttons.
const FOOTER_ACTIONS = [
  { id: "usage", label: "Usage limits", icon: "heroicons/chart-pie" },
  { id: "monitor", label: "System monitor", icon: "heroicons/cpu-chip", rail: true },
  { id: "awake", label: "Keep computer awake", icon: "kx/cup", rail: true },
  { id: "machine", label: "Add machine", icon: "heroicons/server-stack", mod: "machine-add" },
  { id: "customize", label: "Customize", icon: "heroicons/square-3-stack-3d", mod: "customize" },
];
// The expanded sidebar footer draws its own Usage button; a layout of one's own can still have
// the old status strip's.
function hasUsageButton(node) {
  if (!node || node.hidden) return false;
  if (node.content?.mod === "workspace-status" && node.content.props?.usage) return true;
  if (node.content?.mod === "workspace-chrome" && node.content.props?.footer && !narrow()) return true;
  const children = node.children ?? [];
  if (node.type === "stack") {
    const visible = children.filter((child) => !child.hidden);
    return hasUsageButton(visible.find((child) => child.id === node.active) ?? visible[0]);
  }
  return children.some(hasUsageButton);
}

const menuShowsUsage = () => !usageOff() && !hasUsageButton(layout());
const footerActions = () => FOOTER_ACTIONS.filter((a) => a.id === "usage" ? menuShowsUsage() : !a.rail || narrow());
const FIRST_CHECK = 1000;
const WATCH = 30_000;
const FIRST_SKILLS_CHECK = 20_000;

// The popovers the footer's buttons open: the same ones, with the same sources, the status strip
// under the work card opened before the footer took its buttons. Each source tells the popover's
// close which press it was, so a press that closes one doesn't open it again.
const USAGE = "usage-status", USAGE_WIDTH = POPOVER_WIDTH, USAGE_HEIGHT = 540;
const MONITOR = "system-monitor-status", MONITOR_WIDTH = 440, MONITOR_HEIGHT = 400;
// workspace-status's awake menu: 6 px padding, its 32 px header, three 48 px rows.
const AWAKE = "keep-awake", AWAKE_WIDTH = 290, AWAKE_HEIGHT = 2 * 6 + 32 + 3 * 48;
const AWAKE_MODE = "awake.mode";
const AWAKE_TITLE = "Keep computer awake";
const AWAKE_MODES = [
  { mode: "on", label: "On" },
  { mode: "auto", label: "Agent" },
  { mode: "off", label: "Off" },
];
const NOTES = "terminal-notes-status";

// How tall the usage roster for `machine` will be, up to the popup's height cap: 14 px around,
// the 34 px title row, the 36 px buttons, and per provider a card with a line of chips per three.
function usageHeight(machine) {
  const entries = Object.values(shared("usage")?.entries ?? {});
  const rowsHeight = entries.filter((row) => row.machine === machine).reduce((height, row) =>
    height + 70 + 22 * Math.ceil(row.limits.length / 3), 0);
  return Math.min(USAGE_HEIGHT, 114 + (rowsHeight || 50));
}

// Where a popover `width` px wide (window px) opens from a footer button, its top at `y`: right
// edges lined up, unless that would cross the window's left edge (the footer sits at the bottom
// left), then left edges lined up. Never above the window's top.
const above = (bounds, width, y) => {
  const x = bounds.x + bounds.width - width;
  return { x: x < 0 ? bounds.x : x, y: Math.max(0, y) };
};

const awakeMode = () => AWAKE_MODES.find(({ mode }) => mode === shared(AWAKE_MODE)) ?? AWAKE_MODES[2];
function awakeNow(mode) {
  const status = window()?.awake;
  return status?.mode === mode && status.active === true;
}
function lidNote() {
  const platform = window()?.platform;
  if (platform === "macos") return "Closing the Mac's lid still allows sleep.";
  if (platform === "windows") return "Closing the lid follows your Windows power settings.";
  return "Kavex also asks the system to stay awake when the lid closes.";
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => {
  const sidebar = find(layout(), "sidebar");
  return Math.min(sidebar?.size?.px ?? Infinity, sidebar?.max ?? Infinity) < 160;
};

const warning = () => nearLimit(shared("usage")?.entries, Date.now());
const skillUpdates = () => Boolean(shared("skills.updates")?.length);

const sidebarPx = () => find(layout(), "sidebar")?.size?.px;
export default class WorkspaceChrome extends View {
  // Usage checks run here and not in the popover, which stops when it closes: one closed midway
  // would leave its check cut off, and keep the next from starting.
  //
  // No footer owns the timer: a copy can go at any moment (a layout switch, a reload), and one left
  // owning it would end the checks, with nothing to tell the others. So each one only looks, and
  // whichever finds a check due first starts it. That's safe with any number of them: mods share
  // one script thread and `checkUsage` marks a pass as started with no wait after looking, so a
  // second footer always sees the mark.
  init(_props, cx) {
    if (props()?.footerMenu) {
      this.menuFocus = cx.focus_handle();
      this.menuFocus.focus();
      this.menuIndex = 0;
      return;
    }
    if (!props()?.footer) return;
    this.presses = {};
    this.wasActive = window()?.active !== false;
    cx.timer.after(FIRST_CHECK, (cx) => {
      if (window()?.active !== false) cx.spawn(() => checkUsage({ activate: true }));
    });
    // Skills follow the same rule: any footer may run a due check (skills.js).
    cx.timer.after(FIRST_SKILLS_CHECK, (cx) => cx.spawn(() => runSkills((m) => m.checkSkills({ within: SKILLS_EVERY }))));
    cx.timer.every(WATCH, (cx) => {
      if (window()?.active !== false) cx.spawn(() => checkUsage({ within: EVERY }));
      cx.spawn(() => runSkills((m) => m.checkSkills({ within: SKILLS_EVERY })));
      // A limit passing its reset time changes no data, so nothing else would redraw the dot.
      const warned = this.warned;
      this.warned = menuShowsUsage() && warning();
      if (this.warned !== warned) cx.notify();
    });
    cx.spawn(async (cx) => {
      for (;;) {
        const command = await nextCommand();
        if (command === "check-usage") cx.spawn(() => checkUsage());
        if (command === "refresh-usage") cx.spawn(() => checkUsage({ force: true }));
        if (command === "allow-opencode") cx.spawn(() => allowOpencode());
        if (command === "check-skills") cx.spawn(() => runSkills((m) => m.checkSkills({ force: true })));
      }
    });
  }

  close() {
    if (props()?.footerMenu) setShared("popup.closed", { from: FOOTER_MENU, at: Date.now() });
  }

  // The press that opens a popover, once: where it landed places the popover. Null when the
  // popover it would open is the one this press just closed.
  press(id, source) {
    const press = this.presses[id], shut = shared("popup.closed");
    this.presses[id] = null;
    // The press that dismissed the popup also reaches the trigger.
    if (press && shut?.from === source && shut.at >= press.at - 100) return null;
    return press ?? {};
  }

  // The footer's icon buttons: 26 px (30 on the rail), radius 8, a 6 px badge dot top right, the
  // pill fill while what it controls is on. Enter and Space click them too.
  button(k, id, icon, label, onClick, opts = {}) {
    const size = opts.size ?? 26;
    const button = h_flex().id(id).w(size).h(size).flex_none().relative().items_center().justify_center()
      .rounded(size > 26 ? 10 : 8).text_color(opts.active ? k.foreground : k.text_secondary)
      .when(Boolean(opts.active), (el) => el.bg(k.pill))
      .role("button").tab_index(0).accessibility_label(opts.name ?? label).cursor_pointer()
      .hover((s) => s.bg(opts.active ? k.pill : k.card).text_color(k.foreground))
      .focus((s) => s.border_2().border_color(k.foreground))
      .on_mouse_down("left", (e) => { this.presses[id] = { at: Date.now(), bounds: e.bounds }; })
      .on_key_down((e, cx) => {
        if (e.key !== "enter" && e.key !== "space") return;
        cx.stop_propagation();
        onClick(e, cx);
      })
      .on_click(onClick)
      .child(svg(icon).size(16).flex_none())
      .when(Boolean(opts.mark), (el) => el.child(div().absolute().top(4).right(4).size(6).rounded_full().bg(opts.mark)));
    if (opts.tip === false) return button;
    return opts.collapsed ? railTooltip(id, label, button, k) : tooltip(id, label, button, k, { sub: opts.sub });
  }

  openActions() {
    const press = this.press("footer-more", FOOTER_MENU);
    if (!press) return;
    const height = footerActions().length * MENU_ROW + 2 * MENU_PAD;
    const zoom = settings().zoom || 1;
    const bounds = press.bounds;
    const machine = spaces().find((s) => s.active)?.machine ?? null;
    openOverlay({
      mod: "workspace-chrome", kind: "popup", width: MENU_WIDTH, height,
      ...(bounds ? { at: above(bounds, MENU_WIDTH * zoom, bounds.y - (height + 6) * zoom) } : {}),
      props: {
        footerMenu: true,
        // Usage limits, chosen here, opens beside the buttons and upward, as tall as its rows need;
        // on the rail, so do System monitor and Keep awake, from the button's foot.
        ...(bounds ? {
          usageAt: { x: bounds.x + bounds.width + 30 * zoom, y: Math.max(0, bounds.y - (usageHeight(machine) + 8) * zoom) },
          beside: { x: bounds.x + bounds.width + 30 * zoom, bottom: bounds.y + bounds.height },
        } : {}),
      },
    });
  }

  chooseAction(action) {
    const { overlay, usageAt, beside } = props(), zoom = settings().zoom || 1;
    const at = (height) => (beside ? { at: { x: beside.x, y: Math.max(0, beside.bottom - height * zoom) } } : {});
    closeOverlay(overlay);
    if (action.mod) run("mod.open", { name: action.mod });
    else if (action.id === "monitor") openOverlay({ mod: "system-monitor", kind: "popup", width: MONITOR_WIDTH, height: MONITOR_HEIGHT,
      ...at(MONITOR_HEIGHT), props: { from: "system-monitor" } });
    else if (action.id === "awake") openOverlay({ mod: "workspace-status", kind: "popup", width: AWAKE_WIDTH, height: AWAKE_HEIGHT,
      ...at(AWAKE_HEIGHT), props: { awakeMenu: true } });
    else openOverlay({ mod: "usage", kind: "popup", width: POPOVER_WIDTH, height: POPOVER_HEIGHT,
      ...(usageAt ? { at: usageAt } : {}), props: { from: "usage" } });
  }

  // The usage roster for the shown space's machine, above the button, as tall as its rows need.
  openUsage() {
    const press = this.press(USAGE, USAGE);
    if (!press) return;
    const machine = spaces().find((s) => s.active)?.machine ?? null;
    const bounds = press.bounds, zoom = settings().zoom || 1;
    const height = usageHeight(machine);
    openOverlay({
      mod: "usage", kind: "popup", width: USAGE_WIDTH, height: USAGE_HEIGHT,
      ...(bounds ? { at: above(bounds, USAGE_WIDTH * zoom, bounds.y - (height + 8) * zoom) } : {}),
      props: { from: USAGE, machine },
    });
  }

  openMonitor() {
    const press = this.press(MONITOR, MONITOR);
    if (!press) return;
    const bounds = press.bounds, zoom = settings().zoom || 1;
    const viewport = globalThis.window?.viewport_size?.();
    const width = viewport?.width > 16 ? Math.min(MONITOR_WIDTH, (viewport.width - 16) / zoom) : MONITOR_WIDTH;
    const height = viewport?.height > 16 ? Math.min(MONITOR_HEIGHT, (viewport.height - 16) / zoom) : MONITOR_HEIGHT;
    openOverlay({
      mod: "system-monitor", kind: "popup", width, height,
      ...(bounds ? { at: above(bounds, width * zoom, bounds.y - height * zoom - 8) } : {}),
      props: { from: MONITOR },
    });
  }

  openAwake(cx) {
    const press = this.press(AWAKE, AWAKE);
    if (!press) return;
    const bounds = press.bounds, zoom = settings().zoom || 1;
    this.awakeOpenedAt = Date.now();
    openOverlay({
      mod: "workspace-status", kind: "popup", width: AWAKE_WIDTH, height: AWAKE_HEIGHT,
      ...(bounds ? { at: above(bounds, AWAKE_WIDTH * zoom, bounds.y - (AWAKE_HEIGHT + 6) * zoom) } : {}),
      props: { awakeMenu: true },
    });
    cx?.notify();
  }

  // The focused terminal's saved notes, if the agents list says it has some. A late read or a
  // saved snapshot from another terminal or run must never label this session.
  sessionNotes() {
    const status = shared("terminal.notes"), focus = focused();
    if (!status?.count) return null;
    const source = terminals().find((term) => term.address === (focus?.shown ?? focus?.terminal));
    const key = source && JSON.stringify([source.address, source.created_ms ?? source.pid,
      source.foreground?.pid, source.program?.key, source.labels?.["kavex.session"]]);
    return key === status.key ? status : null;
  }

  openNotes(status) {
    if (this.sessionNotes()?.key !== status.key) return;
    openOverlay({ mod: "agents", kind: "dialog", width: 520, props: { notes: "browse", source: status.source } });
  }

  // Keep awake: on (the pill fill) while the system is held awake. Its card says the mode, whether
  // it holds now, and what the lid does; it stays away while its menu is open, which it would cover.
  awakeButton(k) {
    const { mode, label } = awakeMode(), active = awakeNow(mode);
    const status = `${label} · ${active ? "Active" : "Inactive"}`;
    const closed = shared("popup.closed");
    if (this.awakeOpenedAt && closed?.from === AWAKE && closed.at >= this.awakeOpenedAt) this.awakeOpenedAt = null;
    return this.button(k, AWAKE, kx("cup"), AWAKE_TITLE, (_e, cx) => this.openAwake(cx), {
      active, name: `${AWAKE_TITLE}, ${status}`, sub: [status, lidNote()], tip: !this.awakeOpenedAt,
    });
  }

  actionsMenu(k) {
    const actions = footerActions(), selected = Math.min(this.menuIndex, actions.length - 1);
    const marks = { usage: warning() ? k.blocked : null, customize: skillUpdates() ? k.accent : null };
    return v_flex().id("footer-actions").w_full().min_h(0).p(MENU_PAD).track_focus(this.menuFocus)
      .accessibility_label("More actions")
      .on_key_down((e, cx) => {
        const index = Math.min(this.menuIndex, actions.length - 1);
        if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "enter") this.chooseAction(actions[index]);
        else if (e.key === "up" || e.key === "down") {
          this.menuIndex = (index + actions.length + (e.key === "up" ? -1 : 1)) % actions.length;
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .children(actions.map((action, index) => menuItem(k, `footer-action-${action.id}`, {
        icon: ICON(action.icon), label: action.label, selected: index === selected, onClick: () => this.chooseAction(action),
      }).when(Boolean(marks[action.id]), (el) => el.child(div().size(6).mr(3).flex_none().rounded_full().bg(marks[action.id])))));
  }

  // "This computer" (or the shown space's machine), then Notes when the focused terminal has some,
  // More actions, System, Usage, Keep awake and Settings. The rail stacks More actions (which then
  // holds Usage, System and Keep awake) over Settings, as the Rail board does.
  footer(t) {
    const k = look(t), collapsed = narrow();
    this.fitBlock(collapsed);
    this.warned = menuShowsUsage() && warning();
    const settingsButton = this.button(k, "settings", kx("sliders"), "Settings", () => run("app.settings"),
      { size: collapsed ? 30 : 26, mark: updates().app.ready ? k.accent : null, collapsed });
    const more = this.button(k, "footer-more", ICON("heroicons/bars-3"), "More actions", () => this.openActions(),
      { size: collapsed ? 30 : 26, mark: this.warned ? k.blocked : skillUpdates() ? k.accent : null, collapsed });
    if (collapsed) return v_flex().size_full().pb(6).gap(6).items_center().justify_end().child(more).child(settingsButton);

    const bar = h_flex().size_full().pb(2).items_center();
    const notes = this.sessionNotes();
    const machine = spaces().find((s) => s.active)?.machine ?? "This computer";
    return bar.gap(1)
      .child(div().flex_1().min_w(0).px(9).truncate().text_size(12).text_color(k.muted).child(machine))
      .when(Boolean(notes), (el) => el.child(this.button(k, NOTES, kx("note"), "Session notes", () => this.openNotes(notes),
        { sub: `${notes.count} saved ${notes.count === 1 ? "note" : "notes"}` })))
      .child(more)
      .child(this.button(k, MONITOR, ICON("heroicons/cpu-chip"), "System monitor", () => this.openMonitor()))
      .when(shared("usage.enabled") !== false, (el) => el.child(this.button(k, USAGE, ICON("heroicons/chart-pie"), "Usage limits",
        () => this.openUsage(), { mark: !usageOff() && warning() ? k.blocked : null })))
      .child(this.awakeButton(k))
      .child(settingsButton);
  }

  // The shipped footer block is 38 px; on the rail it grows to hold its two stacked buttons.
  fitBlock(collapsed) {
    const block = find(layout(), FOOTER_BLOCK), want = collapsed ? FOOTER_RAIL_PX : FOOTER_PX;
    if (block?.content?.mod !== "workspace-chrome" || block.size?.px === want) {
      this.fitting = null;
      return;
    }
    if (this.fitting === want) return;
    this.fitting = want;
    run("layout.resize", { id: FOOTER_BLOCK, px: want });
  }

  // Saved widths or resize commands can still land between the rail and the labeled sidebar.
  settle(cx) {
    const px = sidebarPx();
    if (px === SIDEBAR_RAIL || px >= SIDEBAR_MIN) {
      const collapsed = px === SIDEBAR_RAIL;
      if (Boolean(shared("sidebar.collapsed")) !== collapsed) setShared("sidebar.collapsed", collapsed);
      return;
    }
    if (snapTarget(px) === null || this.settling === px) return;
    this.settling = px;
    cx.timer.after(SETTLE_MS, () => {
      if (this.settling !== px) return;
      this.settling = null;
      const to = sidebarPx() === px ? snapTarget(px) : null;
      if (to === null) return;
      setShared("sidebar.collapsed", to === SIDEBAR_RAIL);
      run("layout.resize", { id: "sidebar", px: to });
    });
  }

  // The brand row: the logo, "Kavex" and search. On the rail, search alone (and nothing on a Mac,
  // where the window's own buttons sit there).
  brand(k) {
    const collapsed = narrow(), mac = window()?.platform === "macos";
    // The row drags the window: a press on search is the button's own.
    const search = iconButton(k, "search", ICON("heroicons/magnifying-glass"), {
      size: collapsed ? 30 : 28, label: "Search", onClick: () => run("mod.open", { name: "picker" }),
    }).on_mouse_down("left", (_e, cx) => cx.stop_propagation());
    if (collapsed) return h_flex().size_full().items_center().justify_center().when(!mac, (el) => el.child(railTooltip("search", "Search", search, k)));
    return h_flex().size_full().pl(mac ? 76 : 8).pr(4).gap(8).items_center()
      .child(div().relative().size(24).flex_none()
        .child(image("mods/workspace-chrome/logo-base.svg").size_full())
        .child(svg("mods/workspace-chrome/logo-horns.svg").absolute().inset_0().size_full().text_color(k.accent)))
      .child(div().flex_1().min_w(0).truncate().text_size(14.5).font_semibold().text_color(k.foreground).child("Kavex"))
      .child(tooltip("search", "Search", search, k, { anchor: "top_center" }));
  }

  render(cx) {
    const t = theme();
    if (props()?.footerMenu) return this.actionsMenu(look(t));
    if (props()?.footer) {
      const active = window()?.active !== false;
      if (active && this.wasActive === false) cx.spawn(() => checkUsage({ activate: true }));
      this.wasActive = active;
      return this.footer(t);
    }
    this.settle(cx);
    return this.brand(look(t));
  }
}
