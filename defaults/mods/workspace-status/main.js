import { View, div, svg } from "gpui-kit";
import { h_flex, v_flex, HoverCard } from "gpui-base";
import { agents, closeOverlay, focused, openOverlay, props, run, settings, setShared, shared, spaces, terminals, theme, window as appWindow } from "herdr";
import { kx, look } from "./look.js";

const ROSTER_WIDTH = 420;
const ROSTER_HEIGHT = 540;
const SOURCE = "usage-status";
const MONITOR = "system-monitor-status";
// The Popovers board's sizes; the overlay frame draws no border, so nothing is added for one.
const MONITOR_WIDTH = 440;
const MONITOR_HEIGHT = 400;
const AWAKE_SOURCE = "keep-awake";
const AWAKE_WIDTH = 290;
const AWAKE_PAD = 6;
const AWAKE_HEADER = 32;
const AWAKE_ROW = 48;
const AWAKE_INSET = 10;
const STATUS_HEIGHT = 24;
const STATUS_ICON = 16;
const AWAKE_MODE = "awake.mode";
const TITLE = "Keep computer awake";
const MODES = [
  { mode: "on", label: "On", detail: "While Kavex is open" },
  { mode: "auto", label: "Agent", detail: "While local agents work" },
  { mode: "off", label: "Off", detail: "Use system sleep settings" },
];
const AWAKE_HEIGHT = 2 * AWAKE_PAD + AWAKE_HEADER + MODES.length * AWAKE_ROW;

const selectedMode = () => MODES.find(({ mode }) => mode === shared(AWAKE_MODE)) ?? MODES[2];

function isActive(mode) {
  const status = appWindow()?.awake;
  return status?.mode === mode && status.active === true;
}

const activityLabel = (active) => active ? "Active" : "Inactive";
const activityDot = (k, active) => div().size(6).flex_none().rounded_full().bg(active ? k.added : k.text_faint);

// A strip button: icon and word, the hover grey under the pointer, an accent ring under the keyboard.
const footerButton = (id, label, k) => h_flex().id(id).h(STATUS_HEIGHT).px(5).gap(5).items_center().flex_none()
  .rounded(7).border_1().border_color(k.clear).role("button").accessibility_label(label).cursor_pointer()
  .focus((el) => el.border_color(k.accent).text_color(k.foreground))
  .hover((el) => el.bg(k.hover).text_color(k.foreground));
const statusIcon = (name) => svg(kx(name)).size(STATUS_ICON).flex_none();

function lidNote() {
  const platform = appWindow()?.platform;
  if (platform === "macos") return "Closing the Mac's lid still allows sleep.";
  if (platform === "windows") return "Closing the lid follows your Windows power settings.";
  return "Kavex also asks the system to stay awake when the lid closes.";
}

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    const config = props();
    if (config?.monitor) {
      this.monitorFocus = cx.focus_handle();
      this.notesFocus = cx.focus_handle();
    }
    if (!config?.awakeMenu) return;
    this.menuFocus = cx.focus_handle();
    this.menuFocus.focus();
    this.menuIndex = MODES.indexOf(selectedMode());
  }

  close() {
    if (props()?.awakeMenu) setShared("popup.closed", { from: AWAKE_SOURCE, at: Date.now() });
  }

  openAwake(cx) {
    const press = this.awakePress, closed = shared("popup.closed");
    this.awakePress = null;
    if (press && closed?.from === AWAKE_SOURCE && closed.at >= press.at - 100) return;
    const bounds = press?.bounds, zoom = settings().zoom || 1;
    const viewport = bounds ? null : window.viewport_size();
    const right = bounds ? bounds.x + bounds.width : viewport.width - 15 * zoom;
    const top = bounds ? bounds.y : viewport.height - 30 * zoom;
    this.awakeOpenedAt = Date.now();
    openOverlay({
      mod: "workspace-status", kind: "popup", width: AWAKE_WIDTH, height: AWAKE_HEIGHT,
      at: { x: right - AWAKE_WIDTH * zoom, y: top - (AWAKE_HEIGHT + 6) * zoom },
      props: { awakeMenu: true },
    });
    cx?.notify();
  }

  choose(mode) {
    setShared(AWAKE_MODE, mode);
    closeOverlay(props().overlay);
  }

  pointAt(index, inside, cx) {
    if (inside) {
      this.pointedIndex = index;
      this.navigatedByKey = false;
    } else if (this.pointedIndex === index) {
      this.pointedIndex = null;
      this.menuIndex = MODES.indexOf(selectedMode());
    } else return;
    cx.notify();
  }

  // The Popovers board's menu: the title and whether it's holding the computer awake now, then
  // the three modes with the saved one checked.
  awakeMenu(k) {
    const current = selectedMode();
    const active = isActive(current.mode);
    const highlighted = this.pointedIndex ?? this.menuIndex;
    return v_flex().id("awake-menu").w_full().p(AWAKE_PAD).track_focus(this.menuFocus)
      .role("list_box").accessibility_label(TITLE).text_size(13).text_color(k.foreground)
      .on_key_down((e, cx) => {
        const index = this.pointedIndex ?? this.menuIndex;
        if (e.key === "enter" || e.key === "space") this.choose(MODES[index].mode);
        else if (e.key === "escape") closeOverlay(props().overlay);
        else if (e.key === "up" || e.key === "down") {
          this.navigatedByKey = true;
          this.pointedIndex = null;
          this.menuIndex = (index + MODES.length + (e.key === "up" ? -1 : 1)) % MODES.length;
          cx.notify();
        } else return;
        cx.stop_propagation();
      })
      .child(h_flex().h(AWAKE_HEADER).flex_none().px(AWAKE_INSET).pt(6).pb(8).gap(12).items_center()
        .child(div().flex_1().min_w(0).truncate().font_semibold().child(TITLE))
        .child(h_flex().gap(6).flex_none().items_center().text_size(12).text_color(k.muted)
          .child(activityDot(k, active)).child(activityLabel(active))))
      .child(v_flex().id("awake-options").children(MODES.map(({ mode, label, detail }, index) => {
        const selected = mode === current.mode;
        const pointed = index === this.pointedIndex;
        const focused = index === highlighted && this.navigatedByKey;
        // The check stays on the saved mode. Only one row gets the fill as input moves.
        const filled = pointed || (selected && this.pointedIndex == null && !this.navigatedByKey);
        return h_flex().id(`awake-${mode}`).h(AWAKE_ROW).flex_none().px(AWAKE_INSET - 1).gap(10).items_center()
          .rounded(9).border_1().border_color(focused ? k.accent : k.clear).cursor_pointer()
          .role("list_box_option").aria_selected(selected).accessibility_label(`${label}. ${detail}`)
          .when(filled, (el) => el.bg(k.pill))
          .when(index === highlighted, (el) => el.aria_active_descendant())
          .on_hover((inside, cx) => this.pointAt(index, inside, cx))
          .on_click(() => this.choose(mode))
          .child(v_flex().flex_1().min_w(0).gap(2)
            .child(div().truncate().line_height("16px").child(label))
            .child(div().truncate().text_size(12).line_height("16px").text_color(k.muted).child(detail)))
          .when(selected, (el) => el.child(svg(kx("check")).size(16).flex_none().text_color(k.accent)));
      })));
  }

  awakeButton(k) {
    const { mode, label } = selectedMode();
    const active = isActive(mode);
    const status = `${label} · ${activityLabel(active)}`;
    const button = footerButton("keep-awake", `${TITLE}, ${status}`, k).tab_index(0)
      .text_color(active ? k.foreground : k.text_secondary)
      .on_mouse_down("left", (e) => { this.awakePress = { at: Date.now(), bounds: e.bounds }; })
      .on_click((_e, cx) => this.openAwake(cx))
      .child(statusIcon("cup"))
      .child("Keep awake")
      .child(activityDot(k, active));
    const closed = shared("popup.closed");
    if (this.awakeOpenedAt && closed?.from === AWAKE_SOURCE && closed.at >= this.awakeOpenedAt) {
      this.awakeOpenedAt = null;
    }
    // An open hover card would overlap the menu's last options.
    if (this.awakeOpenedAt) return button;
    return HoverCard.new("kavex-chrome-tooltip-keep-awake").anchor("bottom_center").open_delay(300).close_delay(0)
      .trigger(button)
      .content(v_flex().role("tooltip").w(260).mb(6).px(12).py(10).gap(4).rounded(12).bg(k.raised).shadow_md()
        .text_size(12).text_color(k.muted)
        .child(div().text_size(13).font_semibold().text_color(k.foreground).child(TITLE))
        .child(div().text_color(k.text_secondary).child(status))
        .child(div().line_height("17px").child(lidNote())));
  }

  open(machine) {
    const press = this.pressed, closed = shared("popup.closed");
    this.pressed = null;
    if (press && closed?.from === SOURCE && closed.at >= press.at - 100) return;
    const bounds = press?.bounds, zoom = settings().zoom || 1;
    const entries = Object.values(shared("usage")?.entries ?? {});
    // Leave room for the roster above the button, up to the popup's height cap: 14 px around,
    // the 34 px title row, the 36 px buttons, and per provider a card with a line of chips per three.
    const rowsHeight = entries.filter((row) => row.machine === machine).reduce((height, row) =>
      height + 70 + 22 * Math.ceil(row.limits.length / 3), 0);
    const height = Math.min(ROSTER_HEIGHT, 114 + (rowsHeight || 50));
    openOverlay({
      mod: "usage",
      kind: "popup",
      width: ROSTER_WIDTH,
      height: ROSTER_HEIGHT,
      ...(bounds ? { at: { x: bounds.x + bounds.width - ROSTER_WIDTH * zoom, y: bounds.y - (height + 8) * zoom } } : {}),
      props: { from: SOURCE, machine },
    });
  }

  openMonitor() {
    const press = this.monitorPressed, closed = shared("popup.closed");
    this.monitorPressed = null;
    if (press && closed?.from === MONITOR && closed.at >= press.at - 100) return;
    const bounds = press?.bounds, zoom = settings().zoom || 1;
    const viewport = globalThis.window?.viewport_size();
    const width = viewport?.width > 16 ? Math.min(MONITOR_WIDTH, (viewport.width - 16) / zoom) : MONITOR_WIDTH;
    const height = viewport?.height > 16 ? Math.min(MONITOR_HEIGHT, (viewport.height - 16) / zoom) : MONITOR_HEIGHT;
    const at = bounds
      ? { x: bounds.x + bounds.width - width * zoom, y: bounds.y - height * zoom - 8 }
      : viewport && { x: viewport.width - width * zoom - 12, y: viewport.height - (height + 24) * zoom - 14 };
    openOverlay({
      mod: "system-monitor", kind: "popup", width, height,
      ...(at ? { at } : {}),
      props: { from: MONITOR },
    });
  }

  sessionNotes() {
    const status = shared("terminal.notes"), focus = focused();
    if (!status?.count) return null;
    const source = terminals().find((term) => term.address === (focus?.shown ?? focus?.terminal));
    // A late read or saved snapshot from another terminal/run must never label this session.
    const key = source && JSON.stringify([source.address, source.created_ms ?? source.pid,
      source.foreground?.pid, source.program?.key, source.labels?.["kavex.session"]]);
    return key === status.key ? status : null;
  }

  openNotes(status) {
    if (this.sessionNotes()?.key !== status.key) return;
    openOverlay({ mod: "agents", kind: "dialog", width: 520, props: { notes: "browse", source: status.source } });
  }

  notesButton(k, status) {
    return footerButton("terminal-notes-status", "Session notes", k)
      .tooltip(`${status.count} saved ${status.count === 1 ? "note" : "notes"}`)
      .when(Boolean(this.notesFocus), (el) => el.track_focus(this.notesFocus).tab_stop(true))
      .on_key_down((event, cx) => {
        if (event.key !== "enter" && event.key !== "space") return;
        cx.stop_propagation();
        this.openNotes(status);
      })
      .on_click(() => this.openNotes(status))
      .child(statusIcon("note"))
      .child("Notes");
  }

  // The old status bar, for a personal layout that still mounts this mod with no props.
  legacy(k, space) {
    const list = agents(), needs = list.filter((agent) => agent.status === "blocked").length;
    const label = (icon, text) => h_flex().gap(6).items_center()
      .child(svg(`mods/workspace-chrome/icons/${icon}.svg`).size(16)).child(text);
    return h_flex().size_full().px(14).gap(16).items_center().bg(k.panel).border_t(1).border_color(k.border).text_size(12).text_color(k.muted)
      .child(label("machine", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), (el) => el.child(label("branch", space.branch)))
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(k.text_faint)).child(`${list.length} agents`)
        .when(needs > 0, (el) => el.child(div().text_color(k.blocked).child(`· ${needs} needs you`))))
      .child(div().flex_1())
      .child(div().id("palette").text_color(k.text_faint).on_click(() => run("app.palette"))
        .child(`${appWindow()?.platform === "macos" ? "⌘" : "Ctrl"} Shift P  commands`));
  }

  render() {
    const k = look(theme()), config = props();
    if (config?.awakeMenu) return this.awakeMenu(k);
    const space = spaces().find((space) => space.active);
    if (!config?.usage && !config?.monitor) return this.legacy(k, space);
    const notes = config.monitor ? this.sessionNotes() : null;

    // A personal layout can still mount this as a strip; the sidebar footer opens the same popovers.
    return h_flex().size_full().px(9).gap(2).items_center().justify_end().text_size(12).text_color(k.text_secondary)
      .when(Boolean(notes), (el) => el.child(this.notesButton(k, notes)))
      .when(config.monitor, (el) => el.child(footerButton(MONITOR, "System monitor", k).tooltip("System monitor")
        .when(Boolean(this.monitorFocus), (el) => el.track_focus(this.monitorFocus).tab_stop(true))
        .on_key_down((event, cx) => {
          if (event.key !== "enter" && event.key !== "space") return;
          cx.stop_propagation();
          this.openMonitor();
        })
        .on_mouse_down("left", (e) => { this.monitorPressed = { at: Date.now(), bounds: e.bounds }; })
        .on_click(() => this.openMonitor())
        .child(statusIcon("cpu"))
        .child("System")))
      .when(config.usage && shared("usage.enabled") !== false, (el) => el.child(footerButton(SOURCE, "Usage limits", k)
        .on_mouse_down("left", (e) => { this.pressed = { at: Date.now(), bounds: e.bounds }; })
        .on_click(() => this.open(space?.machine ?? null))
        .child(statusIcon("pie"))
        .child("Usage")))
      .when(config.usage, (el) => el.child(this.awakeButton(k)));
  }
}
