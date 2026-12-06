// First-run welcome over the live app; records finished/skipped in frame.welcomed.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar } from "gpui-base";
import { spaces, run, theme, props, closeOverlay, setShared, shared, hc, appHome, readTextFile, writeTextFile, settings, layout, keys } from "herdr";
import { button, iconButton, keycap, kx, look, MONO, segmented, stepper, toggle } from "./look.js";

const I = (name) => `mods/workspace-chrome/icons/${name}.svg`;
const PAGES = 4;
const ASK = "Read ~/.config/kavex/AGENTS.md, then tell me what you can change in Kavex.";
const MIGRATE = "Read `kavex --skill`, then migrate my keybinds and settings from ~/.config/herdr/config.toml";
const APPEARANCES = [
  [null, "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];
// The panels the layout offers (its "panel-body" stack), as the tab bar's buttons.
const PANELS = [
  { id: "files", icon: "heroicons/folder", title: "Files", about: "The folder you're in as a tree. Open a file to read it, highlighted." },
  { id: "changes", icon: "git-branch-outline", title: "Changes", about: "What your agents changed: every file with its diff." },
];

// The key bound to a command, as people press it: "Ctrl+Shift+P".
function bound(action) {
  const k = keys().find((b) => b.section === "global" && b.action === action);
  return k ? k.keys.split("-").map((p) => (p === "cmd" ? "\u2318" : p.charAt(0).toUpperCase() + p.slice(1))).join("+") : null;
}

function find(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const c of node.children ?? []) {
    const f = find(c, id);
    if (f) return f;
  }
  return null;
}

export default class Welcome extends View {
  init(_props, cx) {
    this.page = 1;
    this.machines = [];
    this.copied = null;
    this.appearance = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    // It opens while the window is still starting, which takes the keyboard
    // back for its first pane: take it again once that's done.
    cx.timer.after(600, () => this.handle.focus());
    cx.spawn(async (cx) => {
      try {
        this.appearance = JSON.parse((await readTextFile(`${appHome()}/settings.json`)) ?? "{}").appearance ?? null;
      } catch {}
      await this.loadMachines();
      cx.notify();
    });
    // Machines added meanwhile (the Add a machine dialog) appear.
    cx.timer.every(3000, (cx) => {
      if (this.page !== 2) return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
  }

  async loadMachines() {
    const r = await hc(["machine", "ls", "--json"]).catch(() => null);
    try {
      this.machines = r?.code === 0 ? (JSON.parse(r.stdout).machines ?? []).filter((m) => !m.temporary) : [];
    } catch {
      this.machines = [];
    }
  }

  done(outcome) {
    setShared("frame.welcomed", outcome);
    closeOverlay(props().overlay);
  }

  start() {
    this.done("finished");
    if (spaces().length === 0) run("space.new");
  }

  setAppearance(value, cx) {
    this.appearance = value;
    cx.spawn(async (cx) => {
      const file = `${appHome()}/settings.json`;
      for (let i = 0; i < 3; i++) {
        const raw = await readTextFile(file);
        let p = {};
        try {
          p = raw ? JSON.parse(raw) : {};
        } catch {
          return;
        }
        if (value === null) delete p.appearance;
        else p.appearance = value;
        try {
          await writeTextFile(file, JSON.stringify(p, null, 2) + "\n", raw);
          break;
        } catch {}
      }
      cx.notify();
    });
    cx.notify();
  }

  // The panels picked: the tab bar shows a button for each.
  panels() {
    return shared("workspace.panels") ?? PANELS.map((p) => p.id);
  }

  togglePanel(id) {
    const on = this.panels().includes(id);
    const next = on ? this.panels().filter((x) => x !== id) : [...this.panels(), id];
    setShared("workspace.panels", next);
    const L = layout();
    if (!find(L, "panel")) return;
    if (on) {
      if (find(L, "panel-body")?.active === id || next.length === 0) run("layout.hide", { id: "panel" });
    } else {
      run("layout.select", { stack: "panel-body", child: id });
      run("layout.show", { id: "panel" });
    }
  }

  // Pieces -------------------------------------------------------------

  para(k, text) {
    return div().w_full().text_size(13).line_height("20px").text_color(k.text_secondary).child(text);
  }

  // A page's title, 18 / 600, and what it's about under it.
  title(k, text, sub) {
    return v_flex()
      .gap(8)
      .child(div().text_size(18).font_semibold().text_color(k.foreground).child(text))
      .when(Boolean(sub), (el) => el.child(this.para(k, sub)));
  }

  // A heading in the body's own size: a section of a page, or a card's.
  heading(k, text) {
    return div().text_size(13).font_medium().text_color(k.foreground).child(text);
  }

  feature(k, icon, title, body) {
    return h_flex()
      .gap(12)
      .items_start()
      .child(h_flex().size(30).flex_none().rounded(10).bg(k.accent_text_soft).items_center().justify_center().text_color(k.accent_text).child(svg(I(icon)).size(16)))
      .child(v_flex().flex_1().min_w(0).gap(3).child(this.heading(k, title)).child(this.para(k, body)));
  }

  // A line to give your agent, mono on the well, with its Copy button.
  copyLine(k, text, id = "w-copy") {
    const copied = this.copied === id;
    return h_flex()
      .gap(10)
      .items_center()
      .pl(14)
      .pr(10)
      .py(10)
      .rounded(12)
      .bg(k.well)
      .child(div().flex_1().min_w(0).font_family(MONO).text_size(12).line_height("18px").text_color(k.foreground).child(text))
      .child(button(k, id, copied ? "Copied" : "Copy", "secondary", {
        small: true,
        icon: copied ? kx("check") : null,
        onClick: (_e, cx) => {
          cx.write_to_clipboard(text);
          this.copied = id;
          cx.notify();
        },
      }));
  }

  comingFromHerdr(k) {
    return v_flex()
      .gap(8)
      .p(14)
      .rounded(14)
      .bg(k.card)
      .child(this.heading(k, "Coming from herdr?"))
      .child(this.copyLine(k, MIGRATE, "w-migrate-copy"));
  }

  // Pages ---------------------------------------------------------------

  pageOne(k) {
    const zoom = Math.round((settings().zoom ?? 1) * 100);
    return v_flex()
      .gap(14)
      .child(this.title(k, "Kavex runs your terminals in the background", "The terminals and agents you open here don't live in this window. They run in herdr-core, a small background program on your computer. Close Kavex, update it, or let it crash, and your agents keep working."))
      .child(this.feature(k, "heroicons/bell", "Agents tell you when they need you", "A ring while one works, “Needs you” when it asks something, a sound when it finishes."))
      .child(this.feature(k, "heroicons/square-3-stack-3d", "Agents can start helpers", "They show up under the agent that started them. Click one to watch it."))
      .child(this.feature(k, "heroicons/server-stack", "Your other machines, in the same window", "A server or a Mac mini runs its own herdr-core, so its agents keep going even while this laptop sleeps."))
      .child(
        h_flex()
          .gap(24)
          .items_center()
          .child(h_flex().gap(10).items_center()
            .child(div().text_color(k.text_secondary).child("Appearance"))
            .child(segmented(k, "w-seg", APPEARANCES.map(([id, label]) => ({ id: id ?? "system", label })), this.appearance ?? "system", (id, _e, cx) => this.setAppearance(id === "system" ? null : id, cx), { small: true })))
          .child(h_flex().gap(10).items_center()
            .child(div().text_color(k.text_secondary).child("Size"))
            .child(stepper(k, "w-zoom", `${zoom}%`, () => run("app.zoom_out"), () => run("app.zoom_in"), { width: 44 }))),
      )
      .child(this.comingFromHerdr(k));
  }

  machineRow(k, icon, name, note, ok) {
    return h_flex()
      .h(40)
      .px(12)
      .gap(10)
      .items_center()
      .child(h_flex().size(20).flex_none().items_center().justify_center().text_color(k.muted).child(svg(I(icon)).size(16)))
      .child(div().flex_1().min_w(0).truncate().text_color(k.foreground).child(name))
      .child(div().flex_none().text_size(12).text_color(k.muted).child(note))
      .child(div().size(6).flex_none().rounded(3).bg(ok ? k.done : k.status.idle.dot));
  }

  pageTwo(k) {
    return v_flex()
      .gap(14)
      .child(this.title(k, "Add your other machines", "Pick a host from your ssh config. Kavex connects, installs herdr-core there if it's missing, and lists that machine in the sidebar with its own spaces."))
      .child(
        v_flex()
          .p(4)
          .rounded(14)
          .bg(k.card)
          .child(this.machineRow(k, "kx/monitor", "This computer", "here", true))
          .children(this.machines.map((m) => this.machineRow(k, "heroicons/server-stack", m.name, m.state === "connected" ? "connected" : (m.state ?? "offline").replace(/_/g, " "), m.state === "connected")))
          .child(
            h_flex()
              .id("w-add-machine")
              .h(40)
              .px(12)
              .gap(10)
              .items_center()
              .rounded(10)
              .cursor_pointer()
              .text_color(k.accent_text)
              .hover((s) => s.bg(k.hover))
              .on_click(() => run("mod.open", { name: "machine-add" }))
              .child(h_flex().size(20).flex_none().items_center().justify_center().child(svg(I("heroicons/plus")).size(16)))
              .child("Add a machine"),
          ),
      )
      .child(div().text_color(k.muted).child("Not now? Add machine is at the bottom of the sidebar too."));
  }

  // A panel to turn on: the pill grey while it's on. The whole card toggles it.
  panelCard(k, p) {
    const on = this.panels().includes(p.id);
    return h_flex()
      .id(`w-panel-${p.id}`)
      .p(14)
      .gap(12)
      .items_start()
      .rounded(14)
      .bg(on ? k.pill : k.card)
      .cursor_pointer()
      .on_click((_e, cx) => {
        this.togglePanel(p.id);
        cx.notify();
      })
      .child(h_flex().size(30).flex_none().rounded(10).bg(k.well).items_center().justify_center().text_color(k.text_secondary).child(svg(I(p.icon)).size(20)))
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(3)
          .child(
            h_flex()
              .gap(8)
              .items_baseline()
              .child(this.heading(k, p.title))
              .child(div().font_family(MONO).text_size(11).text_color(k.muted).child(`mods/${p.id}`)),
          )
          .child(this.para(k, p.about)),
      )
      .child(div().flex_none().mt(5).child(toggle(k, `w-panel-${p.id}-on`, on, { label: `${p.title} panel` })));
  }

  pageThree(k) {
    // The first look at this page asks: nothing is picked yet (skipping the
    // welcome leaves both on).
    if (shared("workspace.panels") === undefined || shared("workspace.panels") === null) setShared("workspace.panels", []);
    return v_flex()
      .gap(14)
      .child(this.title(k, "Choose your panels", "Kavex comes with a couple of panels. Turn one on and it appears beside your terminals. Drag this window aside to see it. Later, the buttons in the tab bar open and close them."))
      .child(v_flex().gap(10).children(PANELS.map((p) => this.panelCard(k, p))))
      .child(
        div()
          .px(14)
          .py(12)
          .rounded(12)
          .bg(k.well)
          .child(this.para(k, "Ask your agent for a board of your agents, your pull requests, a cost meter, or the sidebar on the right. Not sure what's possible? Ask it that too.")),
      );
  }

  pageFour(k) {
    const pal = bound("app.palette");
    const section = (title, text) => v_flex().gap(4).child(this.heading(k, title)).child(this.para(k, text));
    return v_flex()
      .gap(14)
      .when(Boolean(pal), (el) =>
        el.child(
          h_flex()
            .gap(14)
            .items_center()
            .p(14)
            .rounded(14)
            .bg(k.accent_text_soft)
            .child(h_flex().flex_none().gap(3).children(pal.split("+").map((part) => keycap(k, part))))
            .child(
              v_flex()
                .flex_1()
                .min_w(0)
                .gap(2)
                .child(this.heading(k, "One key opens everything"))
                .child(this.para(k, "It opens the command palette, with every action by name and its key. It works the same in every layout.")),
            ),
        ),
      )
      .child(this.title(k, "Make it yours", "Every part of this window is a layout or a mod: plain files your agent can change or add to. Give it this line to start:"))
      .child(this.copyLine(k, ASK))
      .child(this.para(k, "Then ask for anything: “move the sidebar to the right”, “a panel with my pull requests”."))
      .child(section("Your terminals, outside this window too", "hc is herdr-core's command line. In any terminal, hc ls lists everything running and hc attach t3 jumps into one. Your agents can use it to start and watch other agents for you. Tell them to read hc's help, or make it a skill."))
      .child(section("More examples in Settings", "Settings › Look offers Kavex and Terminals as layouts to try or start from. Your agent can copy either and change anything."))
      .child(div().text_color(k.muted).child("Something off or missing? Settings › Send feedback. We read every one."));
  }

  render() {
    const k = look(theme());
    const go = (page, cx) => {
      this.page = Math.max(1, Math.min(PAGES, page));
      cx.notify();
    };
    const dots = h_flex()
      .gap(5)
      .items_center()
      .children([...Array(PAGES)].map((_, i) => i + 1).map((p) => div().w(p === this.page ? 16 : 5).h(5).rounded(3).bg(p === this.page ? k.foreground : k.hover_strong)));
    return v_flex()
      .id("welcome")
      .track_focus(this.handle)
      .size_full()
      .text_size(13)
      .text_color(k.foreground)
      .on_key_down((e, cx) => {
        const key = e.key;
        const m = e.modifiers;
        if (key === "escape") return this.done("skipped");
        if (m.control || m.alt || m.platform) return;
        if (key === "enter" || key === "right") {
          if (this.page === PAGES) return key === "enter" ? this.start() : undefined;
          go(this.page + 1, cx);
        } else if (key === "left") go(this.page - 1, cx);
        else return;
        cx.stop_propagation();
      })
      .child(
        h_flex()
          .flex_none()
          .h(48)
          // Only the header drags the window, and only it shows the grab hand.
          .cursor_grab()
          .pl(18)
          .pr(10)
          .gap(10)
          .items_center()
          .child(div().relative().size(32).flex_none()
            .child(image("mods/workspace-chrome/logo-base.svg").size_full())
            .child(svg("mods/workspace-chrome/logo-horns.svg").absolute().inset_0().size_full().text_color(k.accent)))
          .child(div().text_size(14).font_semibold().child("Welcome to Kavex"))
          .child(div().px(7).py(1).rounded(8).bg(k.pill).text_size(11).text_color(k.muted).child("BETA"))
          .child(div().flex_1())
          .child(div().text_size(12).text_color(k.muted).child("Drag to move"))
          .child(iconButton(k, "w-close", I("heroicons/x-mark"), { label: "Close", onClick: () => this.done("skipped") }).on_mouse_down("left", (_e, cx) => cx.stop_propagation())),
      )
      // A bar that always shows: a page taller than the window should look it.
      .child(
        div()
          .relative()
          .flex_1()
          .min_h(0)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(
            div()
              .id("w-body")
              .size_full()
              .overflow_y_scroll()
              // Padding inside, not on the scroll area: there it counts as
              // content and a page that fits still shows a bar.
              .child(div().px(22).pt(10).pb(4).child([this.pageOne, this.pageTwo, this.pageThree, this.pageFour][this.page - 1].call(this, k))),
          )
          .child(Scrollbar.vertical("w-body").mode("always").absolute().inset_0()),
      )
      .child(
        h_flex()
          .flex_none()
          .pl(22)
          .pr(18)
          .pt(14)
          .pb(16)
          .gap(8)
          .items_center()
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(dots)
          .child(div().flex_1())
          .when(this.page > 1, (el) => el.child(button(k, "w-back", "Back", "ghost", { onClick: (_e, cx) => go(this.page - 1, cx) })))
          .child(
            this.page < PAGES
              ? button(k, "w-next", this.page === 2 && !this.machines.length ? "Not now" : "Next", "primary", { onClick: (_e, cx) => go(this.page + 1, cx) })
              : button(k, "w-start", spaces().length ? "Done" : "Open a space", "primary", { onClick: () => this.start() }),
          ),
      );
  }
}
