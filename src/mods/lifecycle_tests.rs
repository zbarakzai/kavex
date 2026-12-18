use super::*;
use gpui::{IntoElement, Render, TestAppContext, VisualTestContext};
use std::ops::Deref;
use gpui_shell::{ShellRoot, ShellRuntime, policy::Policy};
use std::{cell::Cell, rc::Rc, sync::atomic::{AtomicU64, Ordering}, time::Instant};

struct Fixture(PathBuf);
impl Fixture {
    fn new(source: &str) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = PathBuf::from(format!("/var/tmp/herdr-lifecycle-{}-{}", std::process::id(), NEXT.fetch_add(1, Ordering::Relaxed)));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("main.js"), source).unwrap();
        Self(dir)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) { let _ = std::fs::remove_dir_all(&self.0); }
}
struct Empty;
impl Render for Empty {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl IntoElement {
        gpui::div()
    }
}

struct Mounted(gpui::Entity<ShellRoot>);
impl Render for Mounted {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl IntoElement {
        self.0.clone()
    }
}

#[gpui::test]
fn size_change_reports_initial_and_resized_layout_without_pointer_input(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { note } from "fixture";
export default class extends View {
  render() {
    return div().id("root").size_full().border(3).p(7)
      .on_size_change((size, cx) => { note(size.width, size.height); cx.notify(); });
  }
}"#);
    let sizes = Rc::new(RefCell::new(Vec::new()));
    let calls = sizes.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push((a.number(0)?, a.number(1)?));
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    assert_eq!(sizes.borrow().len(), 1);
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    assert_eq!(sizes.borrow().len(), 1, "unchanged layout must not repeat the callback");
    visual.simulate_resize(gpui::size(gpui::px(720.), gpui::px(480.)));
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    assert_eq!(sizes.borrow().last().copied(), Some((720., 480.)));
    assert_eq!(sizes.borrow().len(), 2);
}

#[gpui::test]
fn external_file_drops_reach_mod_elements(cx: &mut TestAppContext) {
    use gpui::{ExternalPaths, FileDropEvent, InputEvent};
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { note } from "fixture";
export default class extends View {
  render() {
    return div().size_full().on_drop((event, cx) => { note(event.paths); cx.stop_propagation(); });
  }
}"#);
    let paths = Rc::new(RefCell::new(Vec::new()));
    let calls = paths.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(from_host(a.value(0)?));
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    visual.update(|window, cx| {
        let position = gpui::point(gpui::px(20.), gpui::px(20.));
        window.dispatch_event(FileDropEvent::Entered {
            position,
            paths: ExternalPaths([PathBuf::from("/var/tmp/screenshot.png"), PathBuf::from("/var/tmp/a file.jpg")].into_iter().collect()),
        }.to_platform_input(), cx);
        window.draw(cx).clear(cx);
        window.dispatch_event(FileDropEvent::Submit { position }.to_platform_input(), cx);
    });
    visual.run_until_parked();
    assert_eq!(*paths.borrow(), vec![json!(["/var/tmp/screenshot.png", "/var/tmp/a file.jpg"])]);
}

#[gpui::test]
fn a_mod_element_drags_its_paths_and_a_press_stays_a_click(cx: &mut TestAppContext) {
    use gpui::{Modifiers, MouseButton, point, px};
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { note } from "fixture";
export default class extends View {
  render() {
    return div().size_full()
      .child(div().id("row").h(40).w_full().drag_paths("/var/tmp/a file.md").on_click(() => note("click")))
      .child(div().h(40).w_full().drag_paths("/var/tmp/b.md"))
      .child(div().h(40).w_full().on_drop((event, cx) => { note(event.paths); cx.stop_propagation(); }));
  }
}"#);
    let notes = Rc::new(RefCell::new(Vec::new()));
    let calls = notes.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(from_host(a.value(0)?));
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    let (row, bare, target) = (point(px(20.), px(20.)), point(px(20.), px(60.)), point(px(20.), px(100.)));

    visual.simulate_click(row, Modifiers::none());
    visual.update(|window, cx| window.draw(cx).clear(cx));
    assert_eq!(*notes.borrow(), vec![json!("click")]);

    visual.simulate_mouse_down(row, MouseButton::Left, Modifiers::none());
    visual.simulate_mouse_move(target, MouseButton::Left, Modifiers::none());
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.simulate_mouse_up(target, MouseButton::Left, Modifiers::none());
    visual.run_until_parked();
    assert_eq!(*notes.borrow(), vec![json!("click"), json!(["/var/tmp/a file.md"])]);

    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.simulate_mouse_down(bare, MouseButton::Left, Modifiers::none());
    visual.simulate_mouse_move(target, MouseButton::Left, Modifiers::none());
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.simulate_mouse_up(target, MouseButton::Left, Modifiers::none());
    visual.run_until_parked();
    assert_eq!(notes.borrow().last(), Some(&json!(["/var/tmp/b.md"])), "a row with only drag_paths, no id and no click, must still drag");
}

#[gpui::test]
fn drag_paths_refuses_nothing_to_drag_and_anything_but_strings(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { note } from "fixture";
export default class extends View {
  render() {
    for (const paths of [[], ["/var/tmp/a.md", 1]]) {
      try { div().drag_paths(...paths); note("accepted"); } catch (e) { note(e.message); }
    }
    return div();
  }
}"#);
    let notes = Rc::new(RefCell::new(Vec::new()));
    let calls = notes.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(from_host(a.value(0)?));
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    let refused = json!("drag_paths(...paths) expects one or more paths as strings");
    assert_eq!(*notes.borrow(), vec![refused.clone(), refused]);
}

#[gpui::test]
fn mod_run_rejects_unknown_arguments_before_queueing_a_command(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { run } from "herdr";
import { note } from "fixture";
export default class extends View {
  init() {
    for (const [name, args] of [["space.close", {space: "X", confirmed: true}], ["terminal.kill", {id: "X"}]]) {
      try { run(name, args); note("accepted invalid command"); }
      catch (error) { note(String(error)); }
    }
  }
  render() { return div(); }
}"#);
    let seen = Rc::new(RefCell::new(Vec::new()));
    let calls = seen.clone();
    gpui_shell::policy::set_default(Policy::new()
        .with_host_module(module(Instance { name: "test".into(), props: Value::Null }, 0)).unwrap()
        .with_host_module(HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(a.string(0)?.to_owned());
            Ok(HostValue::Null)
        })).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let _root = window.update(cx, |_, window, cx| runtime.try_load(&fixture.0, window, cx).unwrap()).unwrap();
    let seen = seen.borrow();
    assert_eq!(seen.len(), 2);
    assert!(seen[0].contains("space.close: unknown argument(s): space; valid arguments: id, confirmed"), "{}", seen[0]);
    assert!(seen[1].contains("terminal.kill: unknown argument(s): id; valid arguments: terminal"), "{}", seen[1]);
}

#[gpui::test]
fn each_copy_is_refreshed_for_the_live_data_it_has_read(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let mut kept = Vec::new();
    // In render, outside render (kept from then on), and nothing live at all.
    for (copy, body) in [
        (9101, "render() { return div().child(String(agents().length + panes().length)); }"),
        (9102, "init() { this.n = terminals().length; } render() { return div(); }"),
        (9103, "render() { return div().child(String(theme().background ?? \"\")); }"),
    ] {
        let fixture = Fixture::new(&format!(
            "import {{ View, div }} from \"gpui-kit\";\nimport {{ agents, panes, terminals, theme }} from \"herdr\";\nexport default class extends View {{ {body} }}"
        ));
        gpui_shell::policy::set_default(Policy::new()
            .with_host_module(module(Instance { name: "test".into(), props: Value::Null }, copy)).unwrap());
        let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
        let mut visual = VisualTestContext::from_window(*window.deref(), cx);
        visual.update(|window, cx| window.draw(cx).clear(cx));
        visual.run_until_parked();
        kept.push((fixture, window));
    }
    assert!(reads(9101, part::AGENTS) && reads(9101, part::PANES));
    assert!(!reads(9101, part::TERMINALS | part::SPACES | part::FOCUSED | part::WINDOW));
    assert!(reads(9102, part::TERMINALS) && !reads(9102, part::AGENTS | part::PANES));
    assert!(!reads(9103, u16::MAX), "theme() is no live part: a theme change refreshes every copy");
    assert!(reads(9101, part::AGENTS | part::TERMINALS), "any part read is enough");
    forget_reads(9101);
    assert!(!reads(9101, part::AGENTS));
}

#[gpui::test]
fn close_is_once_and_awaits_its_promise(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { note } from "fixture";
export default class extends View {
  close(cx) {
    note("start");
    return Promise.resolve().then(() => { note("done"); cx.notify(); });
  }
  render() { return div(); }
}"#);
    let seen = Rc::new(RefCell::new(Vec::new()));
    let calls = seen.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(a.string(0)?.to_owned());
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let root = window.update(cx, |_, window, cx| runtime.try_load(&fixture.0, window, cx).unwrap()).unwrap();
    window.update(cx, |_, window, cx| {
        let deadline = Instant::now() + Duration::from_millis(250);
        runtime.close(&root, deadline, window, cx).detach();
        runtime.close(&root, deadline, window, cx).detach();
    }).unwrap();
    cx.run_until_parked();
    assert_eq!(*seen.borrow(), ["start", "done"]);
    window.update(cx, |_, window, _| window.remove_window()).unwrap();
}

#[gpui::test]
fn close_starts_native_work_before_releasing_the_copy(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { start } from "fixture";
export default class extends View {
  close() { start(); }
  render() { return div(); }
}"#);
    let started = Rc::new(Cell::new(false));
    let call = started.clone();
    let completed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let complete = completed.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").async_function("start", move |_| {
            call.set(true);
            let complete = complete.clone();
            let (tx, rx) = async_channel::bounded(1);
            std::thread::spawn(move || {
                complete.store(true, Ordering::SeqCst);
                let _ = tx.send_blocking(());
            });
            Ok(async move { let _ = rx.recv().await; Ok(HostValue::Null) })
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let root = window.update(cx, |_, window, cx| runtime.try_load(&fixture.0, window, cx).unwrap()).unwrap();
    window.update(cx, |_, window, cx| runtime.close(&root, Instant::now() + Duration::from_millis(250), window, cx).detach()).unwrap();
    drop(root);
    cx.run_until_parked();
    assert!(started.get());
    for _ in 0..100 {
        if completed.load(Ordering::SeqCst) { break; }
        std::thread::sleep(Duration::from_millis(1));
    }
    assert!(completed.load(Ordering::SeqCst));
    window.update(cx, |_, window, _| window.remove_window()).unwrap();
}

#[gpui::test]
fn final_close_pumps_native_awaits_before_the_window_goes(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { wait, note } from "fixture";
export default class extends View {
  async close(cx) { await cx.sleep(1); await wait(); note(); await wait(); note(); }
  render() { return div(); }
}"#);
    let completed = Rc::new(Cell::new(0));
    let calls = completed.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture")
            // Native work that finishes on another thread: its answer reaches the script only
            // through close_now's pump. Nothing here waits on the clock, so a busy machine
            // can't push it past the deadline (it used to sleep 10 ms twice inside 250).
            .async_function("wait", |_| {
                let (tx, rx) = async_channel::bounded(1);
                std::thread::spawn(move || { let _ = tx.send_blocking(()); });
                Ok(async move { let _ = rx.recv().await; Ok(HostValue::Null) })
            })
            .function("note", move |_| { calls.set(calls.get() + 1); Ok(HostValue::Null) })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let root = window.update(cx, |_, window, cx| runtime.try_load(&fixture.0, window, cx).unwrap()).unwrap();
    window.update(cx, |_, window, cx| {
        // The deadline only stops a pump that never finishes; final_close_stops_waiting_at_its_deadline tests it.
        runtime.close_now(&root, Instant::now() + Duration::from_secs(30), window, cx);
        assert_eq!(completed.get(), 2, "both native awaits must finish before window destruction");
        window.remove_window();
    }).unwrap();
}

#[gpui::test]
fn final_close_stops_waiting_at_its_deadline(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { wait } from "fixture";
export default class extends View {
  async close() { await wait(); }
  render() { return div(); }
}"#);
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").async_function("wait", |_| Ok(std::future::pending::<gpui_shell::HostResult>()))
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let root = window.update(cx, |_, window, cx| runtime.try_load(&fixture.0, window, cx).unwrap()).unwrap();
    let start = Instant::now();
    window.update(cx, |_, window, cx| {
        runtime.close_now(&root, start + Duration::from_millis(15), window, cx);
        window.remove_window();
    }).unwrap();
    assert!(start.elapsed() < Duration::from_millis(200));
}

#[gpui::test]
fn close_interrupts_a_synchronous_loop_at_the_shared_deadline(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
export default class extends View {
  close() { while (true) {} }
  render() { return div(); }
}"#);
    gpui_shell::policy::set_default(Policy::new());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|_, _| Empty);
    let root = window.update(cx, |_, window, cx| runtime.try_load(&fixture.0, window, cx).unwrap()).unwrap();
    let start = Instant::now();
    window.update(cx, |_, window, cx| runtime.close(&root, start + Duration::from_millis(15), window, cx).detach()).unwrap();
    assert!(start.elapsed() < Duration::from_millis(200));
    cx.run_until_parked();
    window.update(cx, |_, window, _| window.remove_window()).unwrap();
}

#[gpui::test]
fn a_visible_tooltip_lets_the_user_click_its_trigger(cx: &mut TestAppContext) {
    use gpui::{point, px};
    cx.update(gpui_shell::init);
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { HoverCard } from "gpui-base";
import { note } from "fixture";
export default class extends View {
  render() {
    // The window edge pushes the card over the trigger when there is no room above it.
    return div().p(16).flex().items_start().child(HoverCard.new("kavex-chrome-tooltip-fixture").anchor("bottom_center").open_delay(10)
      .on_open_change(open => note(open ? "shown" : "hidden"))
      .trigger(div().size(32).on_click(() => note("click")))
      .content(div().role("tooltip").w(80).h(50).child("Open files")));
  }
}"#);
    let events = Rc::new(RefCell::new(Vec::new()));
    let calls = events.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(a.string(0)?.to_owned());
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);

    visual.update(|window, cx| window.draw(cx).clear(cx));
    let center = point(px(32.), px(32.));
    visual.simulate_mouse_move(center, None, Default::default());
    visual.executor().advance_clock(std::time::Duration::from_millis(100));
    visual.run_until_parked();
    visual.update(|window, cx| window.draw(cx).clear(cx));
    assert_eq!(*events.borrow(), ["shown"]);

    visual.simulate_click(center, Default::default());
    visual.run_until_parked();
    assert!(events.borrow().iter().any(|event| event == "click"), "{:?}", events.borrow());
}

#[gpui::test]
fn ctrl_a_in_a_mod_text_field_selects_all_of_it_with_kavex_keys_installed(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let keys = crate::keys::parse(include_str!("../../defaults/keys.json")).unwrap();
    cx.update(|cx| crate::keys::install(keys, cx));
    let fixture = Fixture::new(r#"
import { View, div } from "gpui-kit";
import { Input, InputState } from "gpui-base";
import { note } from "fixture";
export default class extends View {
  init() {
    this.address = InputState.new({ value: "https://www.google.com/" });
    this.address.on("change", () => note(this.address.value()));
    this.address.focus();
  }
  render() { return div().size_full().child(Input.new(this.address).w_full().h(28)); }
}"#);
    let values = Rc::new(RefCell::new(Vec::new()));
    let calls = values.clone();
    gpui_shell::policy::set_default(Policy::new().with_host_module(
        HostModule::new("fixture").function("note", move |a| {
            calls.borrow_mut().push(a.string(0)?.to_string());
            Ok(HostValue::Null)
        })
    ).unwrap());
    let runtime = ShellRuntime::new_isolated().unwrap();
    let window = cx.add_window(|window, cx| Mounted(runtime.try_load(&fixture.0, window, cx).unwrap()));
    let mut visual = VisualTestContext::from_window(*window.deref(), cx);
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    visual.simulate_keystrokes(if cfg!(target_os = "macos") { "cmd-a" } else { "ctrl-a" });
    visual.simulate_input("x");
    visual.update(|window, cx| window.draw(cx).clear(cx));
    visual.run_until_parked();
    assert_eq!(values.borrow().last().map(String::as_str), Some("x"), "typed after select-all: {:?}", values.borrow());

    // In the Browser mod its reopen key beats the global new tab; a `mod:browser` binding beats it.
    let first = |cx: &mut gpui::App| {
        let stack = ["Kavex", "Mod mod = browser"].map(|c| gpui::KeyContext::parse(c).unwrap());
        let (found, _) = cx.key_bindings().borrow().bindings_for_input(&[gpui::Keystroke::parse("secondary-shift-t").unwrap()], &stack);
        found[0].action().as_any().downcast_ref::<gpui_shell::action::ShellAction>().unwrap().id().to_owned()
    };
    assert_eq!(cx.update(first), "browser.reopen-tab");
    let mine = crate::keys::parse(r#"{ "mod:browser": { "secondary-shift-t": "tab.new" } }"#).unwrap();
    cx.update(|cx| crate::keys::install(mine, cx));
    assert_eq!(cx.update(first), "tab.new");
}

#[gpui::test]
fn a_text_fields_selection_is_the_accent_and_shows_on_the_field(cx: &mut TestAppContext) {
    use crate::settings::{Appearance, Person, Settings};
    cx.update(|cx| {
        gpui_shell::init(cx);
        for (appearance, dark) in [(Appearance::Light, false), (Appearance::Dark, true)] {
            let person = Person { appearance, ..Person::default() };
            crate::settings::set(Settings::compose(&person, &crate::layout::Look::default(), dark));
            super::apply_theme(cx);
            let theme = crate::settings::theme();
            let color = |key: &str| -> gpui::Hsla { gpui::Rgba::try_from(theme[key].as_str()).unwrap().into() };
            let (accent, well) = (color("accent"), color("well"));
            let selection = gpui_base::Theme::global(cx).tokens.colors.selection;
            assert_eq!((selection.h, selection.s, selection.l), (accent.h, accent.s, accent.l), "the accent's hue ({appearance:?})");
            assert!(selection.a > 0.2 && selection.a < 0.6, "translucent, so the text still reads: {selection:?}");
            // Laid over the address field, it must differ plainly from the field itself.
            let (over, under) = (gpui::Rgba::from(selection), gpui::Rgba::from(well));
            let mix = |a: f32, b: f32| a * over.a + b * (1. - over.a);
            let shown = [mix(over.r, under.r), mix(over.g, under.g), mix(over.b, under.b)];
            let apart = shown.iter().zip([under.r, under.g, under.b]).map(|(a, b)| (a - b).abs()).fold(0., f32::max);
            assert!(apart > 0.1, "{appearance:?}: a selection {shown:?} on the field {under:?} can't be seen");
        }
    });
}
