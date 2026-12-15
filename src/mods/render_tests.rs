//! Shipped JS descriptions and native rendering regressions.
use super::*;
use gpui::TestAppContext;
use gpui_shell::{ShellRuntime, plugin::DescriptionSession, policy::Policy};
use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
    sync::atomic::{AtomicU64, Ordering},
    time::Instant,
};

struct Staged(PathBuf);
impl Staged {
    fn new() -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let path = PathBuf::from(format!(
            "/var/tmp/herdr-render-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::Relaxed)
        ));
        std::fs::create_dir_all(&path).unwrap();
        let staged = Self(path);
        for (folder, files) in [("mods", DEFAULT_MODS), ("frame", FRAME_MODS)] {
            for (name, bytes) in files {
                let path = staged.0.join(folder).join(name);
                std::fs::create_dir_all(path.parent().unwrap()).unwrap();
                std::fs::write(path, bytes).unwrap();
            }
        }
        staged
    }
    fn entries(&self) -> Vec<String> {
        let mut entries = Vec::new();
        for folder in ["mods", "frame"] {
            for entry in std::fs::read_dir(self.0.join(folder)).unwrap() {
                let entry = entry.unwrap();
                assert!(entry.path().join("main.js").is_file(), "missing main.js: {:?}", entry.path());
                entries.push(format!("{folder}/{}", entry.file_name().to_str().unwrap()));
            }
        }
        entries.sort();
        entries
    }
    fn wrapper(&self, entry: &str, setup: &str) -> PathBuf {
        let dir = self.0.clone();
        std::fs::write(dir.join("main.js"), format!(
            "import Real from './{entry}/main.js'; export default class Scenario extends Real {{ init(props, cx) {{ super.init(props, cx); {setup} }} }}"
        )).unwrap();
        dir
    }
}
impl Drop for Staged {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.0).unwrap();
    }
}

#[derive(Default)]
struct Calls {
    unexpected: Vec<String>,
    effects: Vec<(String, Vec<Value>)>,
    shared: BTreeMap<String, Value>,
}

fn updates(app: &str, core: &str) -> Value {
    json!({
        "app": {"version":"0.1.0", "updates":app != "source", "ready": (app == "ready").then_some("0.1.1")},
        "core": {"version":"0.1.5", "ready":(core == "ready").then_some("0.1.6"), "managed":(core == "managed").then_some("homebrew"), "error":(core == "error").then_some("offline"), "updating":core == "updating"},
        "checked":1700000000, "checks":app != "source", "checking":false
    })
}

fn fixture(populated: bool, props: Value, update: Value) -> BTreeMap<String, Value> {
    let program =
        json!({"key":"pi", "name":"Pi", "icon":null, "tint":true, "tile":"#334455", "color":"#aabbcc", "shell":false, "agent":true});
    let mut values = BTreeMap::from([
        ("props".into(), props),
        ("machines".into(), json!([{ "name": null, "layout": "ready" }])),
        ("spaces".into(), json!([])), ("agents".into(), json!([])), ("terminals".into(), json!([])), ("panes".into(), json!([])), ("focused".into(), Value::Null),
        ("layout".into(), serde_json::from_str(include_str!("../../defaults/layouts/main.json")).unwrap()),
        ("layouts".into(), json!(crate::window::shipped_layouts())),
        ("theme".into(), serde_json::to_value(&*crate::settings::theme()).unwrap()),
        ("settings".into(), serde_json::to_value(crate::settings::Settings::default()).unwrap()),
        ("fonts".into(), json!(["Monospace", "Sans"])),
        ("updates".into(), update),
        ("window".into(), json!({"platform":"linux","titlebar":"none","buttons":true,"maximized":false,"fullscreen":false,"active":true})),
        ("placement".into(), Value::Null),
        ("home".into(), json!("/fixture")), ("appHome".into(), json!("/fixture/app")),
        ("keys".into(), Value::Array(serde_json::from_str::<BTreeMap<String, BTreeMap<String, String>>>(include_str!("../../defaults/keys.json")).unwrap().into_iter().flat_map(|(section, bindings)| bindings.into_iter().map(move |(keys, action)| json!({"section":section,"keys":keys,"action":action}))).collect())),
        ("commands".into(), Value::Array(crate::commands::COMMANDS.iter().map(|c| json!({"name":c.name,"about":c.about,"args":c.args.iter().map(|a| json!({"name":a.name,"required":a.required})).collect::<Vec<_>>()})).collect())),
    ]);
    if populated {
        values.insert("spaces".into(), json!([
            {"id":"s1","index":1,"name":"Local","folder":"/fixture/project","machine":null,"branch":"main","active":true,"status":"working","tabs":[{"id":"tab1","index":1,"name":"Build","active":true,"status":"working","panes":1,"zoomed":false,"settled":false,"settled_at":null,"changed_at":1700000000000i64,"working_since":1700000000000i64}]},
            {"id":"s2","index":2,"name":"Remote","folder":"/remote/project","machine":"remote","branch":null,"active":false,"status":"done","tabs":[{"id":"tab2","index":1,"name":"Done","active":true,"status":"done","panes":1,"zoomed":false,"settled":false,"settled_at":null,"changed_at":null,"working_since":null}]}
        ]));
        values.insert("panes".into(), json!([{"pane":"p1","terminal":"t1","tab":"tab1","title":"Build","cwd":"/fixture/project","branch":"main","status":"working","app":"pi","program":program,"focused":true,"zoomed":false}, {"pane":"p2","terminal":"t2","tab":"tab2","title":"Remote task","cwd":"/remote/project","branch":null,"status":"done","app":"pi","program":program,"focused":false,"zoomed":false}]));
        values.insert("terminals".into(), json!([{"address":"t1","name":"Build","title":"Build","argv":["pi"],"parent":null,"labels":{},"state":"running","status":"working","report":{"app":"pi"},"program":program,"cwd":"/fixture/project"}, {"address":"t2","name":"Remote task","title":"Remote task","argv":["pi"],"parent":null,"labels":{},"state":"running","status":"done","report":{"app":"pi"},"program":program,"cwd":"/remote/project"}]));
        values.insert("agents".into(), json!([{"address":"t1","pane":"p1","space":"s1","space_name":"Local","tab":"tab1","tab_index":1,"tab_name":"Build","status":"working","app":"pi","program":program,"title":"Build","seq":1,"focused":true}, {"address":"t2","pane":"p2","space":"s2","space_name":"Remote","tab":"tab2","tab_index":1,"tab_name":"Done","status":"done","app":"pi","program":program,"title":"Remote task","seq":2,"focused":false}]));
        values.insert(
            "focused".into(),
            json!({"space":"s1","tab":"tab1","pane":"p1","terminal":"t1","agent":"t1","shown":null,"cwd":"/fixture/project"}),
        );
    }
    values
}

fn module(values: BTreeMap<String, Value>, calls: Rc<RefCell<Calls>>) -> HostModule {
    let mut module = HostModule::new("herdr");
    for (name, value) in values {
        module = module.function(name, move |_| Ok(to_host(&value)));
    }
    let shared = calls.clone();
    module = module.function("shared", move |a| {
        Ok(shared.borrow().shared.get(a.string(0)?).map(to_host).unwrap_or(HostValue::Null))
    });
    let shared = calls.clone();
    module = module.function("setShared", move |a| {
        shared.borrow_mut().shared.insert(a.string(0)?.into(), from_host(a.value(1)?));
        Ok(HostValue::Null)
    });
    for name in ["run", "playSound", "setAgentOrder", "openOverlay", "closeOverlay", "notify", "presentUpdateNotes"] {
        let calls = calls.clone();
        module = module.function(name, move |a| {
            if name == "run" {
                let name = a.string(0)?;
                if let Some(command) = crate::commands::find(name) {
                    let args = a.get(1).map(from_host).unwrap_or(Value::Null);
                    crate::commands::validate_args(command, &args).unwrap();
                } else {
                    // A mod's own commands reach it through `nextCommand`, so the app's table doesn't list them.
                    let owner = name.split_once('.').map(|(owner, _)| owner).unwrap_or_default();
                    let shipped = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults/mods").join(owner);
                    assert!(!owner.is_empty() && shipped.is_dir(), "unknown shipped mod command {name}");
                }
            }
            calls
                .borrow_mut()
                .effects
                .push((name.into(), (0..2).filter_map(|i| a.get(i).map(from_host)).collect()));
            Ok(if name == "openOverlay" || name == "notify" {
                "fixture-overlay".into()
            } else {
                HostValue::Null
            })
        });
    }
    module = module.async_function("knownAgents", |_| Ok(async { Ok(HostValue::Array(vec![])) }));
    module = module.async_function("pickFolder", |_| Ok(async { Ok(HostValue::Null) }));
    module = module.async_function("revealTerminalNote", |_| Ok(async { Ok(HostValue::Bool(false)) }));
    module = module.async_function("systemSnapshot", |_| Ok(async { Ok(HostValue::Null) }));
    for name in ["nextCommand", "watchFolder"] {
        module = module.async_function(name, |_| Ok(std::future::pending::<gpui_shell::HostResult>()));
    }
    for name in ["exec", "hc", "readTextFile", "writeTextFile"] {
        let calls = calls.clone();
        module = module.async_function(name, move |a| {
            let first = a.get(0).map(from_host).unwrap_or(Value::Null);
            let reply = match name {
                "readTextFile" if first == "/fixture/app/settings.json" || first == "/fixture/.ssh/config" => Some(Value::Null),
                "readTextFile" if first == "/fixture/app/recovery-machines.json" => Some(Value::Null),
                "readTextFile" if first.as_str().is_some_and(|p| p.starts_with("/fixture/app/terminal-notes/")) => Some(Value::Null),
                // Customize's skills: their list, what's installed, Claude Code's plugins (skills.js).
                "readTextFile"
                    if first.as_str().is_some_and(|p| p.starts_with("/fixture/app/skills") || p.ends_with("/.claude/plugins/installed_plugins.json")) =>
                {
                    Some(Value::Null)
                }
                "readTextFile" => first
                    .as_str()
                    .and_then(|p| p.strip_prefix("/fixture/app/layouts/"))
                    .and_then(|p| p.strip_suffix(".json"))
                    .filter(|n| crate::window::shipped_layouts().contains(n))
                    .map(|_| json!("{}")),
                "hc" if first == json!(["machine", "ls", "--json"]) => {
                    Some(json!({"code":0,"stdout":"{\"machines\":[{\"name\":\"remote\",\"state\":\"online\"}]}","stderr":""}))
                }
                "hc" if first == json!(["server", "status", "--json"]) => {
                    Some(json!({"code":0,"stdout":"{\"core\":{\"id\":\"fixture-core\"}}","stderr":""}))
                }
                "hc" if first.as_array().and_then(|a| a.first()).and_then(Value::as_str) == Some("run") => {
                    Some(json!({"code":0,"stdout":"{\"address\":\"t-setup\"}","stderr":""}))
                }
                "exec" if first == "/bin/sh" && a.get(1).map(from_host).and_then(|v| v.get(2).cloned()) == Some(json!("kavex-system-monitor")) => {
                    Some(json!({"code":0,"stdout":"10 4096 8\ncpu 40 1 10 100 9 2 2 6\nMemTotal: 16000 kB\nMemAvailable: 6300 kB\n--\n","stderr":""}))
                }
                // Skills tidy, scan and link with sh scripts named kavex-skills (skills.js): none found.
                "exec" if first == "sh" && a.get(1).map(from_host).and_then(|v| v.get(2).cloned()) == Some(json!("kavex-skills")) => {
                    Some(json!({"code":0,"stdout":"","stderr":""}))
                }
                // The files panel lists a folder with sh: kind and name pairs.
                "exec" if first == "sh" && a.get(1).map(from_host).and_then(|v| v.get(2).cloned()) == Some(json!("files")) => {
                    Some(json!({"code":0,"stdout":"d\u{0}src\u{0}f\u{0}README.md\u{0}","stderr":""}))
                }
                "exec"
                    if first == "git"
                        && [
                            json!(["rev-parse", "--show-toplevel"]),
                            json!(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
                            json!(["status", "--porcelain=v2", "--branch"]),
                            json!(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain=v2", "--branch"]),
                            json!(["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"]),
                            json!(["rev-parse", "--abbrev-ref", "HEAD"]),
                        ]
                        .contains(&a.get(1).map(from_host).unwrap_or(Value::Null)) =>
                {
                    Some(json!({"code":128,"stdout":"","stderr":"fixture: not a git repository"}))
                }
                _ => None,
            };
            let result = if let Some(reply) = reply {
                Ok(to_host(&reply))
            } else {
                let message = format!("unexpected {name}: {first}, {:?}", a.get(1));
                calls.borrow_mut().unexpected.push(message.clone());
                Err(HostError::new(message))
            };
            Ok(std::future::ready(result))
        });
    }
    // Describe the Browser like an ordinary mod without booting its engine.
    crate::browser::attach(module, 0, false).declarations(DECLARATIONS)
}

struct Empty;
impl gpui::Render for Empty {
    fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
        gpui::div()
    }
}

#[gpui::test]
fn toast_shows_the_status_and_the_action_that_will_run(cx: &mut TestAppContext) {
    let staged = Staged::new();
    for (props, icon, label) in [
        (json!({"title":"Saved","level":"success"}), "check", None),
        (json!({"title":"Needs input","level":"error","action":{"name":"agent.focus"}}), "bell", Some("View agent")),
        (json!({"title":"View error","body":"Failed to render","level":"error","details":"trace"}), "warn", Some("Copy details")),
        (json!({"title":"Update","action":{"name":"app.settings","args":{"section":"updates"}}}), "info", Some("Open Updates")),
    ] {
        let tree = describe(cx, &staged, "mods/toast", true, props.clone(), updates("current", "current"), None).unwrap();
        assert!(tree.contains(&format!("mods/workspace-chrome/icons/kx/{icon}.svg")), "{tree}");
        assert_eq!(tree.contains("toast-action"), label.is_some(), "{tree}");
        if let Some(label) = label {
            assert!(tree.contains(label), "{tree}");
        }
        if let Some(body) = props["body"].as_str() {
            assert!(tree.contains(body) && tree.contains("overflow_y_scroll"), "{tree}");
        }
    }
}

fn describe(
    cx: &mut TestAppContext,
    staged: &Staged,
    entry: &str,
    populated: bool,
    props: Value,
    update: Value,
    setup: Option<&str>,
) -> anyhow::Result<String> {
    describe_with_values(cx, staged, entry, fixture(populated, props, update), setup)
}

fn describe_with_values(
    cx: &mut TestAppContext,
    staged: &Staged,
    entry: &str,
    values: BTreeMap<String, Value>,
    setup: Option<&str>,
) -> anyhow::Result<String> {
    let calls = Rc::new(RefCell::new(Calls::default()));
    describe_with_calls(cx, staged, entry, values, setup, calls)
}

fn describe_with_calls(
    cx: &mut TestAppContext,
    staged: &Staged,
    entry: &str,
    values: BTreeMap<String, Value>,
    setup: Option<&str>,
    calls: Rc<RefCell<Calls>>,
) -> anyhow::Result<String> {
    static NEXT_STORE: AtomicU64 = AtomicU64::new(0);
    let policy = Policy::new()
        .with_storage_path(staged.0.join(format!("store-{}.json", NEXT_STORE.fetch_add(1, Ordering::Relaxed))))
        .with_capabilities(Capabilities::new().storage(true).read_roots([staged.0.clone()]))
        .with_host_module(module(values, calls.clone()))?;
    let runtime = ShellRuntime::new_isolated()?;
    let root = setup.map(|s| staged.wrapper(entry, s)).unwrap_or_else(|| staged.0.join(entry));
    let window = cx.add_window(|_, _| Empty);
    let result = window.update(cx, |_, window, cx| {
        let mut session = DescriptionSession::load(runtime, root, policy, window, cx)?;
        let first = session.describe(window, cx)?;
        let second = session.describe(window, cx)?;
        assert!(!first.is_empty() && !second.is_empty(), "empty description: {entry}");
        Ok(second)
    })?;
    window.update(cx, |_, window, _| window.remove_window())?;
    assert!(calls.borrow().unexpected.is_empty(), "{entry}: {:?}", calls.borrow().unexpected);
    result
}

fn props() -> Value {
    json!({"overlay":"o1","pane":"p1","terminal":"t1","space":"s1","tab":"pane","target":{"pane":"p1","terminal":"t1","id":"s1","space":"s1"},"title":"Fixture","value":"Name","command":{"name":"space.rename","args":{"id":"s1"}},"notification":{"title":"Finished","body":"Build done","action":{"name":"app.help"}},"action":"new"})
}

#[gpui::test]
fn shipped_initial_descriptions(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let start = Instant::now();
    let staged = Staged::new();
    let entries = staged.entries();
    let mut count = 0;
    for entry in &entries {
        for populated in [false, true] {
            describe(cx, &staged, entry, populated, props(), updates("current", "current"), None)
                .unwrap_or_else(|e| panic!("{entry}/{}: {e:#}", if populated { "populated" } else { "empty" }));
            count += 1;
        }
    }
    eprintln!(
        "{count} initial-description cases ({} entries, each twice): {:?}",
        entries.len(),
        start.elapsed()
    );
}

#[gpui::test]
fn antigravity_bridge_serializes_under_the_mod_runtime(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let probe = staged.0.join("mods/agents");
    std::fs::write(probe.join("main.js"), r#"
import { View, div } from "gpui-kit";
import { setShared } from "herdr";
import { BRIDGE } from "./antigravity-bridge.js";
setShared("bridge.source", BRIDGE);
export default class Probe extends View { render() { return div().child("Captured bridge"); } }
"#).unwrap();
    let calls = Rc::new(RefCell::new(Calls::default()));
    describe_with_calls(cx, &staged, "mods/agents", fixture(false, props(), updates("current", "current")), None, calls.clone()).unwrap();
    let source = calls.borrow().shared["bridge.source"].as_str().unwrap().to_owned();
    // Load the exact generated artifact as an ordinary module: production forbids eval/Function.
    // Only Node's I/O boundary is doubled here; Bun/Node process tests exercise the real I/O.
    let prefix = r#"
import { View, div } from "gpui-kit";
import { setShared } from "herdr";
const payload = {product:"antigravity",conversation_id:"11111111-2222-4333-8444-555555555555",context_window:{used_percentage:12.5},cost:{total_usd:0}};
const process = {env:{HC_TERMINAL_ID:"t1"},platform:"linux",stdout:{write(){}},exit(){throw new Error("Unexpected exit");}};
const __dirname = "/fixture";
const require = (name) => {
  if (name === "node:fs") return {readFileSync:(file) => file === 0 ? JSON.stringify(payload) : "null"};
  if (name === "node:path") return {join:(...parts) => parts.join("/")};
  if (name === "node:os") return {homedir:() => "/fixture"};
  if (name === "node:child_process") return {spawnSync:(_program,args) => {setShared("bridge.label",args[2]); return {status:0};}};
  throw new Error("Unexpected module");
};
"#;
    std::fs::write(probe.join("main.js"), format!("{prefix}\n{source}\nexport default class Probe extends View {{ render() {{ return div().child('Reported bridge'); }} }}")).unwrap();
    describe_with_calls(cx, &staged, "mods/agents", fixture(false, props(), updates("current", "current")), None, calls.clone()).unwrap();
    let report = calls.borrow().shared["bridge.label"].as_str().unwrap().to_owned();
    let report: Value = serde_json::from_str(report.strip_prefix("kavex.session=antigravity:").unwrap()).unwrap();
    assert_eq!(report["percent"], json!(12.5));
    assert_eq!(report["cost"], json!(0));
}

#[gpui::test]
fn packed_path_points_keep_their_order_around_other_commands(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let folder = staged.0.join("mods/path-order");
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(
        folder.join("main.js"),
        r##"
import { div, View, PathBuilder } from "gpui-kit";
const path = PathBuilder.stroke(1)
  .move_to(1, 2)
  .line_to(3, 4)
  .line_to("50%", 5)
  .dash_array([2])
  .line_to(6, 7)
  .close()
  .build();
export default class PathOrder extends View {
  render() {
    return div()
      .child(window.paint_path(path, "#000").w(200).h(80))
      .child(window.paint_path(path, "#000").w(200).h(80));
  }
}
"##,
    )
    .unwrap();
    let tree = describe(cx, &staged, "mods/path-order", false, props(), updates("current", "current"), None).unwrap();
    let order = [
        "move_to[Number(1.0), Number(2.0)]",
        "line_to[Number(3.0), Number(4.0)]",
        "line_to[Str(\"50%\"), Number(5.0)]",
        "dash_array[Number(2.0)]",
        "line_to[Number(6.0), Number(7.0)]",
        "close[]",
    ];
    let mut rest = tree.as_str();
    for _ in 0..2 {
        for op in order {
            let at = rest.find(op).unwrap_or_else(|| panic!("{op} out of order in {tree}"));
            rest = &rest[at + op.len()..];
        }
    }
}

#[gpui::test]
fn tabs_leave_room_for_macos_traffic_lights(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    for (platform, titlebar, fullscreen, width, lights, zoom, expected) in [
        ("macos", "none", false, 44, true, 1.0, 38),
        ("macos", "none", false, 44, true, 0.5, 120),
        ("macos", "none", false, 44, true, 2.0, 10),
        ("macos", "none", false, 60, true, 1.0, 22),
        ("macos", "none", false, 76, true, 1.0, 10),
        ("macos", "none", false, 268, true, 1.0, 10),
        ("macos", "none", true, 44, true, 1.0, 10),
        ("macos", "system", false, 44, true, 1.0, 10),
        ("macos", "none", false, 44, false, 1.0, 10),
        ("linux", "none", false, 44, true, 1.0, 10),
        ("windows", "none", false, 44, true, 1.0, 10),
    ] {
        let mut values = fixture(true, props(), updates("current", "current"));
        values.insert("window".into(), json!({"platform":platform,"titlebar":titlebar,"fullscreen":fullscreen,"buttons":false}));
        values.get_mut("settings").unwrap()["zoom"] = json!(zoom);
        let layout = values.get_mut("layout").unwrap();
        layout["children"][0]["size"]["px"] = json!(width);
        if !lights {
            layout.as_object_mut().unwrap().remove("traffic_lights");
        }
        let tree = describe_with_values(cx, &staged, "mods/tabs", values, None).unwrap();
        let root = tree.lines().next().unwrap();
        assert!(root.contains(&format!(".pl[Number({expected}.0)]")), "{platform}/{titlebar}/{fullscreen}/{width}/{lights}: {tree}");
        assert!(tree.contains("tab-tab1"), "first tab must remain visible: {tree}");
    }
}

#[gpui::test]
fn windows_tab_buttons_use_matching_vector_icons(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    for platform in ["windows", "linux"] {
        for maximized in [false, true] {
            let mut values = fixture(true, props(), updates("current", "current"));
            values.insert("window".into(), json!({"platform":platform,"buttons":true,"maximized":maximized}));
            let tree = describe_with_values(cx, &staged, "mods/tabs", values, None).unwrap();
            if platform == "windows" {
                for icon in ["win-minimize.svg", if maximized { "win-restore.svg" } else { "win-maximize.svg" }, "win-close.svg"] {
                    assert!(tree.contains(icon), "missing {icon}: {tree}");
                }
            } else {
                assert!(!tree.contains("mods/workspace-chrome/icons/win-"), "{tree}");
                assert!(tree.contains("mods/workspace-chrome/icons/close.svg"), "{tree}");
            }
        }
    }
}

#[gpui::test]
fn font_pickers_contain_scroll_on_the_wrapper(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    for which in ["font", "ui_font"] {
        let mut p = props();
        p["section"] = json!("look");
        let tree = describe(
            cx, &staged, "frame/settings", true, p, updates("current", "current"),
            Some(&format!("this.picking = '{which}';")),
        ).unwrap();
        let scroll = tree.lines().find(|line| line.contains(&format!("st-fl-{which}"))).unwrap();
        assert!(scroll.contains("overflow_y_scrollbar"), "{tree}");
        assert!(!scroll.contains("on_scroll_wheel"), "the native scroller must receive the event: {tree}");
        assert_eq!(tree.matches("on_scroll_wheel").count(), 1, "the wrapper must stop scroll chaining: {tree}");
    }
}

#[gpui::test]
fn check_materializes_retained_elements_in_a_rendered_view(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    for body in [
        "v_flex().h(400).child(v_virtual_list('rows', 0, 28, (i) => 'a', () => { throw new Error('deferred rows ran'); }))",
        "v_flex().h(400).child(v_virtual_list('rows', 1, 28, (i) => 'a', () => { throw new Error('deferred rows ran'); }))",
        "div().w(100).h(50).left(10).transition('left', 200)",
        "div().w(100).h(50).transition('width', 200)",
        "div().w(100).h(50).left(10).spring('left')",
        "div().opacity(0.5).transition('opacity', 200)",
    ] {
        std::fs::write(staged.0.join("main.js"), format!(
            "import {{ View, div }} from 'gpui-kit'; import {{ v_flex, v_virtual_list }} from 'gpui-base'; export default class Demo extends View {{ render() {{ return {body}; }} }}"
        )).unwrap();
        let runtime = ShellRuntime::new_isolated().unwrap();
        let window = cx.add_window(|_, _| Empty);
        let description = window.update(cx, |_, window, cx| runtime.check(&staged.0, window, cx)).unwrap().unwrap();
        assert!(!description.is_empty(), "{body}");
        gpui::AnyWindowHandle::from(window).update(cx, |_, window, _| window.remove_window()).unwrap();
    }
}

#[gpui::test]
fn machine_picker_keeps_long_lists_scrollable(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let tree = describe(
        cx, &staged, "mods/machine-add", false, props(), updates("current", "current"),
        Some("this.hosts = Array.from({length: 30}, (_, i) => ({alias: `host-${i}`, aliases: []}));"),
    ).unwrap();
    let scroll = tree.lines().find(|line| line.contains("ma-hosts")).unwrap();
    assert!(scroll.contains("overflow_y_scroll") && !scroll.contains("overflow_y_scrollbar"), "{tree}");
    assert!(scroll.contains(".min_h[Number(0.0)]"), "{tree}");
    assert!(tree.contains("ma-row-host-29"), "{tree}");
    let rows = tree.lines().filter(|line| line.contains("ma-row-") && line.contains(".flex_none")).count();
    assert_eq!(rows, 30, "rows must not shrink into the viewport: {tree}");
}

#[gpui::test]
fn machine_setup_prompt_stacks_above_the_picker(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let calls = Rc::new(RefCell::new(Calls::default()));
    let policy = Policy::new().with_host_module(module(fixture(false, props(), updates("current", "current")), calls.clone())).unwrap();
    let root = staged.wrapper("mods/machine-add", "cx.spawn(async () => { await this.inTerminal('host'); });");
    let window = cx.add_window(|_, _| Empty);
    let mut session = window.update(cx, |_, window, cx| {
        DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), root, policy, window, cx).unwrap()
    }).unwrap();
    cx.run_until_parked();
    window.update(cx, |_, window, cx| {
        session.describe(window, cx).unwrap();
        window.remove_window();
    }).unwrap();
    let calls = calls.borrow();
    assert!(calls.unexpected.is_empty(), "{:?}", calls.unexpected);
    let spec = &calls.effects.iter().find(|(name, _)| name == "openOverlay").unwrap().1[0];
    assert_eq!(spec["kind"], "dialog");
    assert_eq!(spec["layout"]["children"][1]["content"]["terminal"], "t-setup");
    assert!(!calls.effects.iter().any(|(name, _)| name == "closeOverlay"), "the picker must keep monitoring setup");
}

#[gpui::test]
fn settings_sections_and_updates(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let start = Instant::now();
    let staged = Staged::new();
    for section in ["look", "machines", "recovery", "alerts", "updates"] {
        let mut p = props();
        p["section"] = json!(section);
        describe(cx, &staged, "frame/settings", true, p, updates("current", "current"), None).unwrap();
    }
    for app in ["source", "current", "ready"] {
        for core in ["current", "ready", "error", "managed", "updating"] {
            let mut p = props();
            p["section"] = json!("updates");
            let tree = describe(cx, &staged, "frame/settings", true, p, updates(app, core), None)
                .unwrap_or_else(|e| panic!("updates/{app}/{core}: {e:#}"));
            if app == "current" && core == "current" {
                assert!(
                    tree.contains("check-app") && tree.contains("check-core"),
                    "both update buttons must exist: {tree}"
                );
            }
        }
    }
    eprintln!("Settings cases, each twice: {:?}", start.elapsed());
}

#[gpui::test]
fn system_monitor_samples_on_activation_and_primes_cpu_before_the_regular_poll(cx: &mut TestAppContext) {
    use std::time::Duration;

    cx.update(gpui_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { div } from "gpui-kit";
import Monitor from "./mods/system-monitor/main.js";
export default class Fixture extends Monitor {
    render() { return div().child(`Samples: ${this.history.length}`).child(super.render()); }
}"#).unwrap();
    let context = cx.add_empty_window();
    let mut session = context.update(|window, cx| {
        let values = fixture(false, props(), updates("current", "current"));
        let policy = Policy::new().with_host_module(module(values, Rc::default())).unwrap();
        DescriptionSession::load(ShellRuntime::new_isolated().unwrap(), &staged.0, policy, window, cx).unwrap()
    });
    let mut describe = |context: &mut gpui::VisualTestContext| {
        context.run_until_parked();
        context.update(|window, cx| session.describe(window, cx).unwrap())
    };
    assert!(describe(context).contains("Samples: 0"));
    context.update(|window, _| window.activate_window());
    context.run_until_parked();
    context.executor().advance_clock(Duration::from_millis(100));
    let first = describe(context);
    assert!(first.contains("Samples: 1"), "{first}");
    assert!(first.contains("available"), "{first}");

    context.executor().advance_clock(Duration::from_millis(250));
    let primed = describe(context);
    assert!(primed.contains("Samples: 2"), "{primed}");

    context.deactivate_window();
    context.executor().advance_clock(Duration::from_secs(2));
    assert!(describe(context).contains("Samples: 2"));
}

#[gpui::test]
fn system_monitor_uses_native_snapshot_and_keeps_recent_readings_on_reopen(cx: &mut TestAppContext) {
    use std::sync::{Arc, atomic::AtomicUsize};
    use std::time::Duration;

    cx.update(gpui_shell::init);
    let staged = Staged::new();
    std::fs::write(staged.0.join("main.js"), r#"
import { div } from "gpui-kit";
import { props } from "herdr";
import Monitor from "./mods/system-monitor/main.js";
export default class Fixture extends Monitor {
    init(p, cx) {
        super.init(p, cx);
        if (props()?.closeAfterMs) cx.timer.after(props().closeAfterMs, () => this.close());
    }
    render() {
        return div()
            .child(`Samples: ${this.history.length}`)
            .child(super.render());
    }
}"#).unwrap();

    let calls = Rc::new(RefCell::new(Calls::default()));
    let count = Arc::new(AtomicUsize::new(0));
    let build_policy = |calls: Rc<RefCell<Calls>>, count: Arc<AtomicUsize>, p: Value| {
        let mut values = fixture(false, p, updates("current", "current"));
        values.insert("window".into(), json!({"platform":"windows","titlebar":"none","buttons":true,"maximized":false,"fullscreen":false,"active":true}));
        let m = module(values, calls).async_function("systemSnapshot", move |_| {
            let n = count.fetch_add(1, Ordering::Relaxed) as u64;
            let snap = json!({
                "appPid": 10,
                "cores": 8,
                "capacity": 1000 + n * 400,
                "cpu": { "total": 1000 + n * 400, "busy": 500 + n * 200 },
                "memory": { "total": 16_000_000_000u64, "available": 4_000_000_000u64 },
                "processes": [{ "pid": 10, "parent": 1, "start": 100, "cpu": 200 + n * 40, "memory": 256_000_000u64 }],
            });
            Ok(std::future::ready(Ok(to_host(&snap))))
        });
        Policy::new().with_host_module(m).unwrap()
    };

    let context = cx.add_empty_window();
    context.update(|window, _| window.activate_window());
    context.run_until_parked();
    let mut session = context.update(|window, cx| {
        DescriptionSession::load(
            ShellRuntime::new_isolated().unwrap(),
            &staged.0,
            build_policy(calls.clone(), count.clone(), json!({"closeAfterMs": 1000})),
            window,
            cx,
        ).unwrap()
    });
    context.run_until_parked();
    context.executor().advance_clock(Duration::from_millis(250));
    context.run_until_parked();
    let first = context.update(|window, cx| session.describe(window, cx).unwrap());
    assert!(first.contains("Samples: 2"), "{first}");
    assert!(first.contains("50%"), "expected live CPU reading: {first}");
    assert!(first.contains("75%"), "expected live Memory reading: {first}");

    // Windows release builds used to show the percentages with empty paths for both charts.
    for (metric, min_reading_dots) in [("CPU", 4), ("Memory", 6)] {
        let (_, chart) = first.split_once(&format!("history-{metric}")).expect("history chart");
        let mut paths = chart.lines().skip(1).take_while(|line| line.trim_start().starts_with("path fill"));
        let mut dot_count = || {
            let path = paths.next().expect("chart must paint its grid and readings");
            let dots = path.matches("move_to[").count();
            assert_eq!(path.matches("line_to[").count(), dots * 7, "{metric} dot outlines");
            dots
        };
        assert_eq!(dot_count(), 36 * 8, "{metric} grid");
        assert!(dot_count() >= min_reading_dots, "{metric} sampled column");
    }
    assert!(calls.borrow().unexpected.is_empty(), "native snapshot must not call exec: {:?}", calls.borrow().unexpected);

    // Trigger close(), which saves recent readings into shared storage.
    context.executor().advance_clock(Duration::from_millis(750));
    context.run_until_parked();
    assert!(calls.borrow().shared.contains_key("system-monitor.recent"));

    // Reopening in a deactivated window (before any new sample runs) shows the recent reading immediately, not "Sampling…".
    context.deactivate_window();
    let mut reopened = context.update(|window, cx| {
        DescriptionSession::load(
            ShellRuntime::new_isolated().unwrap(),
            &staged.0,
            build_policy(calls.clone(), count.clone(), props()),
            window,
            cx,
        ).unwrap()
    });
    context.run_until_parked();
    let immediate = context.update(|window, cx| reopened.describe(window, cx).unwrap());
    assert!(!immediate.contains("Sampling"), "reopen should not regress to Sampling…: {immediate}");
    assert!(immediate.contains("50%") && immediate.contains("75%"), "reopen should restore recent readings: {immediate}");
}

#[gpui::test]
fn agents_drag_rows_and_whole_spaces(cx: &mut TestAppContext) {
    use gpui::{Modifiers, MouseButton, ParentElement as _, Styled as _, point, px};

    struct Sidebar(gpui::AnyView);
    impl gpui::Render for Sidebar {
        fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
            gpui::div().w(px(272.)).h(px(400.)).child(self.0.clone())
        }
    }

    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, props(), updates("current", "current"));
    let agents = values.get_mut("agents").unwrap().as_array_mut().unwrap();
    let mut extra = agents[0].clone();
    extra["address"] = json!("t3");
    extra["pane"] = json!("p3");
    extra["focused"] = json!(false);
    agents.insert(1, extra);
    values.get_mut("terminals").unwrap().as_array_mut().unwrap().extend([
        json!({"address":"child","parent":"t1","state":"live","status":"working","created_ms":101}),
        json!({"address":"helper","parent":"child","state":"live","status":"idle","created_ms":102}),
    ]);
    let calls = Rc::new(RefCell::new(Calls::default()));
    calls.borrow_mut().shared.insert("agents.sort".into(), json!("grouped"));
    let runtime = ShellRuntime::new_isolated().unwrap();
    let policy = Policy::new()
        .with_storage_path(staged.0.join("store.json"))
        .with_capabilities(Capabilities::new().storage(true).read_roots([staged.0.clone()]))
        .with_host_module(module(values, calls.clone())).unwrap();
    gpui_shell::policy::set_default(policy);
    let context = cx.add_empty_window();
    let _root = context.update(|window, cx| {
        let root = runtime.try_load(&staged.0.join("mods/agents"), window, cx).unwrap();
        let content = root.read(cx).content().clone();
        window.replace_root(cx, |_, _| Sidebar(content));
        window.draw(cx).clear(cx);
        root
    });
    gpui_shell::policy::set_default(Policy::new());

    // Both levels of the tree open the worker's menu without peeking or moving the parent.
    for (y, worker, title) in [(107., "child:101", "child"), (148., "helper:102", "helper")] {
        let at = point(px(128.), px(y));
        context.simulate_mouse_down(at, MouseButton::Right, Modifiers::none());
        context.simulate_mouse_up(at, MouseButton::Right, Modifiers::none());
        context.run_until_parked();
        assert!(calls.borrow().effects.iter().any(|(name, args)| {
            name == "openOverlay" && args[0]["mod"] == "tab-menu"
                && args[0]["props"] == json!({"agent":true,"worker":worker,"title":title})
        }));
    }
    let mut drag = |from, to, wait_ms| {
        let at = |y| point(px(88.), px(y));
        let modifiers = Modifiers::none();
        context.simulate_mouse_move(at(from), None, modifiers);
        context.simulate_mouse_down(at(from), MouseButton::Left, modifiers);
        context.update(|window, cx| window.draw(cx).clear(cx));
        context.simulate_mouse_move(at(to), MouseButton::Left, modifiers);
        // Check what was painted while held. Looking only at the saved order misses
        // a lifted parent obscuring the next space even when the drop is rejected.
        let tree_bottom = context.update(|window, cx| {
            window.draw(cx).clear(cx);
            let scale = window.scale_factor();
            window.painted_quads().iter()
                .find(|q| q.bounds.size.height.0 == 122. * scale && q.bounds.size.width.0 > 220. * scale)
                .map(|q| q.bounds.bottom().0 / scale)
        });
        context.simulate_mouse_up(at(to), MouseButton::Left, modifiers);
        context.run_until_parked();
        context.update(|window, cx| window.draw(cx).clear(cx));
        // The list commits the order after the floating rows settle into their gap.
        context.executor().advance_clock(std::time::Duration::from_millis(wait_ms));
        context.run_until_parked();
        context.update(|window, cx| window.draw(cx).clear(cx));
        tree_bottom
    };
    // A parent, two workers and a sibling. The remote heading begins at y=225.
    let bottom = drag(66., 260., 200).expect("the lifted parent and both workers");
    assert!(bottom <= 217., "tree intruded into another space at {bottom}");
    assert_eq!(calls.borrow().shared["agents.sort"], "grouped");
    drag(66., 192., 200);
    assert_eq!(calls.borrow().shared["agents.sort"], "manual");
    assert_eq!(calls.borrow().shared["agents.order"][0]["agents"], json!(["t3", "t1"]));
    // Pick up the same heading again before the previous drop finishes settling.
    drag(40., 260., 94);
    drag(114., 40., 200);
    assert_eq!(calls.borrow().shared["agents.order"][0]["id"], "sp-s1");
    drag(40., 260., 200);
    assert_eq!(calls.borrow().shared["agents.order"][1]["agents"], json!(["t3", "t1"]));
    // Right-click the remote agent in its new position. The local tab stays focused.
    let remote = point(px(88.), px(66.));
    context.simulate_mouse_down(remote, MouseButton::Right, Modifiers::none());
    context.simulate_mouse_up(remote, MouseButton::Right, Modifiers::none());
    context.run_until_parked();
    assert!(calls.borrow().effects.iter().any(|(name, args)| {
        name == "openOverlay" && args[0]["mod"] == "tab-menu"
            && args[0]["props"] == json!({"agent":true,"tabs":["tab2"],"space":"s2","title":"Remote task"})
    }));
    assert!(!calls.borrow().effects.iter().any(|(name, _)| name == "run"));
    // A regular click on the top row now focuses the remote agent.
    context.simulate_click(remote, Modifiers::none());
    context.run_until_parked();
    assert!(calls.borrow().effects.iter().any(|(name, args)| {
        name == "run" && args.first() == Some(&json!("pane.focus")) && args[1]["pane"] == "p2"
    }));
}

#[gpui::test]
fn agent_menu_colors_and_renames_the_clicked_tab(cx: &mut TestAppContext) {
    use gpui::{Modifiers, ParentElement as _, Styled as _, point, px};

    struct Popup(gpui::AnyView);
    impl gpui::Render for Popup {
        fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
            gpui::div().w(px(270.)).h(px(96.)).child(self.0.clone())
        }
    }

    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let props = json!({"overlay":"ov","tabs":["tab2"],"space":"s2","agent":true,"title":"Remote task"});
    let values = fixture(true, props, updates("current", "current"));
    let calls = Rc::new(RefCell::new(Calls::default()));
    let runtime = ShellRuntime::new_isolated().unwrap();
    let policy = Policy::new().with_host_module(module(values, calls.clone())).unwrap();
    gpui_shell::policy::set_default(policy);
    let context = cx.add_empty_window();
    let _root = context.update(|window, cx| {
        let root = runtime.try_load(&staged.0.join("mods/tab-menu"), window, cx).unwrap();
        let content = root.read(cx).content().clone();
        window.replace_root(cx, |_, _| Popup(content));
        window.draw(cx).clear(cx);
        root
    });
    gpui_shell::policy::set_default(Policy::new());

    // The last dot and clear control must fit inside the popup and leave it open.
    for (x, colors) in [(23., json!({"tab2":"blue"})), (219., json!({"tab2":"lilac"})), (247., json!({}))] {
        context.simulate_click(point(px(x), px(23.)), Modifiers::none());
        context.run_until_parked();
        assert_eq!(calls.borrow().shared["tab.colors"], colors);
        context.update(|window, cx| window.draw(cx).clear(cx));
    }
    assert!(!calls.borrow().effects.iter().any(|(name, _)| name == "closeOverlay"));
    context.simulate_click(point(px(68.), px(72.)), Modifiers::none());
    context.run_until_parked();
    assert!(calls.borrow().effects.iter().any(|(name, args)| {
        name == "openOverlay" && args[0]["mod"] == "prompt" && args[0]["props"]["value"] == "Remote task"
            && args[0]["props"]["command"] == json!({"name":"tab.rename","args":{"id":"tab2"}})
    }));
}

#[gpui::test]
fn system_monitor_scrolls_to_the_last_agent(cx: &mut TestAppContext) {
    use gpui::{
        AnyView, Context, ElementId, InteractiveElement as _, IntoElement, Modifiers, MouseButton,
        ParentElement as _, Render, ScrollHandle, Styled as _, canvas, div, point, px,
    };

    struct Popup {
        content: AnyView,
        scroll: Rc<RefCell<ScrollHandle>>,
    }

    impl Render for Popup {
        fn render(&mut self, _: &mut gpui::Window, _: &mut Context<Self>) -> impl IntoElement {
            let view_id = ElementId::View(self.content.entity_id());
            let scroll = self.scroll.clone();
            div().w(px(442.)).flex().overflow_hidden().occlude()
                .child(self.content.clone())
                .child(canvas(move |_, window, cx| {
                    window.with_element_namespace(view_id, |window| {
                        window.with_element_namespace("system-monitor", |window| {
                            window.with_element_namespace("monitor-processes", |window| {
                                // Read the handle retained by the shell's scrollable component.
                                let component = format!("gpui_shell::scroll::Scrollable<{}>", std::any::type_name::<gpui::Stateful<gpui::Div>>());
                                window.with_element_namespace(gpui::SharedString::from(component), |window| {
                                    *scroll.borrow_mut() = window
                                        .use_keyed_state("monitor-sessions", cx, |_, _| ScrollHandle::new())
                                        .read(cx)
                                        .clone();
                                });
                            });
                        });
                    });
                }, |_, _, _, _| {}).absolute().size(px(0.)))
        }
    }

    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let root = staged.wrapper("mods/system-monitor", r#"
        this.current = {
            cpu: 21, cores: 8,
            memory: { used: 8 * 1024 ** 3, total: 16 * 1024 ** 3, available: 8 * 1024 ** 3, percent: 50 },
            sessions: Array.from({ length: 12 }, (_, i) => ({
                address: `t${i}`, name: `Agent ${i + 1}`, cpu: 0.8, memory: 64 * 1024 ** 2,
            })),
        };
        "#);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let values = fixture(false, props(), updates("current", "current"));
    gpui_shell::policy::set_default(Policy::new().with_host_module(module(values, Rc::default())).unwrap());
    let context = cx.add_empty_window();
    let scroll = Rc::new(RefCell::new(ScrollHandle::new()));
    context.update(|window, cx| {
        let root = runtime.try_load(&root, window, cx).unwrap();
        let content = root.read(cx).content().clone();
        window.replace_root(cx, |_, _| Popup { content, scroll: scroll.clone() });
        window.draw(cx).clear(cx);
    });
    gpui_shell::policy::set_default(Policy::new());
    let scroll = scroll.borrow().clone();
    let bounds = scroll.bounds();
    assert!(scroll.max_offset().y > px(0.), "the agent rows overflow {bounds:?}");

    let wheel = |context: &mut gpui::VisualTestContext, dy| {
        context.simulate_event(gpui::ScrollWheelEvent {
            position: bounds.center(),
            delta: gpui::ScrollDelta::Pixels(point(px(0.), px(dy))),
            ..Default::default()
        });
        context.update(|window, cx| window.draw(cx).clear(cx));
    };
    wheel(context, -1000.);
    assert_eq!(scroll.offset().y, -scroll.max_offset().y, "the wheel reaches the last agent");
    wheel(context, 1000.);
    assert_eq!(scroll.offset().y, px(0.));

    let thumb = point(bounds.right() - px(8.), bounds.top() + px(16.));
    let end = point(thumb.x, bounds.bottom() - px(1.));
    let modifiers = Modifiers::none();
    context.simulate_mouse_move(thumb, None, modifiers);
    context.simulate_mouse_down(thumb, MouseButton::Left, modifiers);
    context.simulate_mouse_move(end, MouseButton::Left, modifiers);
    context.simulate_mouse_up(end, MouseButton::Left, modifiers);
    context.update(|window, cx| window.draw(cx).clear(cx));
    assert_eq!(scroll.offset().y, -scroll.max_offset().y, "dragging the thumb reaches the last agent");
}

#[gpui::test]
fn animated_images_advance_with_explicit_and_implicit_ids(cx: &mut TestAppContext) {
    use gpui::{IntoElement as _, http_client::{AsyncBody, FakeHttpClient, Response}};
    use image::{Delay, Frame, Rgba, RgbaImage, codecs::gif::GifEncoder};
    use std::{sync::Arc, time::Duration};

    cx.update(gpui_shell::init);
    let mut bytes = Vec::new();
    {
        let mut encoder = GifEncoder::new(&mut bytes);
        for color in [[255, 0, 0, 255], [0, 255, 0, 255]] {
            encoder.encode_frame(Frame::from_parts(RgbaImage::from_pixel(2, 2, Rgba(color)), 0, 0, Delay::from_numer_denom_ms(20, 1))).unwrap();
        }
    }
    let client = FakeHttpClient::create(move |_| {
        let bytes = bytes.clone();
        async move { Ok(Response::builder().status(200).body(AsyncBody::from(bytes)).unwrap()) }
    });
    cx.update(|cx| cx.set_http_client(client));
    let staged = Staged::new();
    for explicit in [false, true] {
        let runtime = ShellRuntime::new_isolated().unwrap();
        let url = format!("https://images.example/animation-{explicit}.gif");
        let source = format!("import {{ View, image }} from 'gpui-kit'; export default class Demo extends View {{ render() {{ return image('{url}'){}.size(20); }} }}", if explicit { ".id('clip')" } else { "" });
        std::fs::write(staged.0.join("main.js"), source).unwrap();
        let context = cx.add_empty_window();
        let view = context.update(|window, cx| {
            window.activate_window();
            let root = runtime.try_load(&staged.0, window, cx).unwrap();
            root.read(cx).content().clone()
        });
        let draw = |context: &mut gpui::VisualTestContext| {
            let view = view.clone();
            context.draw(gpui::Point::default(), gpui::size(gpui::px(40.), gpui::px(40.)), move |_, _| view.into_any_element());
        };
        draw(context);
        context.run_until_parked();
        draw(context);
        assert!(context.update(|window, _| window.is_window_active()));
        let resource = gpui::Resource::Uri(url.into());
        let data: Arc<gpui::RenderImage> = context.update(|_, cx| cx.fetch_asset::<gpui::ImgResourceLoader>(&resource).unwrap().unwrap());
        assert_eq!(data.frame_count(), 2);
        assert!(!context.update(|window, _| window.has_image_atlas_entry(&data)));
        // GPUI's image clock is wall time, not the test executor's clock.
        std::thread::sleep(Duration::from_millis(25));
        draw(context);
        assert!(context.update(|window, _| window.has_image_atlas_entry(&data)), "both animation frames must have painted (explicit id: {explicit})");
    }
}

#[gpui::test]
fn settings_keep_notes_in_the_whats_new_window(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let notes = json!([
        {"version":"1.8.0","date":"2026-10-26","items":[{"headline":"Newest headline","detail":"Newest details","fixed":false,"media":[]},{"headline":"","detail":"Newest fix","fixed":true,"media":[]}],"spotlight":true},
        {"version":"1.7.0","date":"2026-10-25","items":[{"headline":"Older headline","detail":"Older details","fixed":false,"media":[]},{"headline":"Another older headline","detail":"Hidden detail","fixed":false,"media":[]}],"spotlight":true}
    ]);
    let mut update = updates("ready", "current");
    update["notes"] = notes.clone();
    let mut p = props();
    p["section"] = json!("updates");
    let tree = describe(cx, &staged, "frame/settings", true, p, update.clone(), None).unwrap();
    assert!(tree.contains("st-whats-new") && tree.contains("st-app-update") && tree.contains("st-check-core"));
    assert!(!tree.contains("Newest details") && !tree.contains("Older headline"));
    let mut p = props();
    p["notes"] = notes;
    let tree = describe(cx, &staged, "frame/whatsnew", true, p, update, None).unwrap();
    assert!(tree.contains("Newest details") && tree.contains("Older details"));
    assert!(tree.contains("Also fixed") && tree.contains("Newest fix"));
    assert!(tree.contains("Oct 26") && !tree.contains("2026-10-26"));
}

#[gpui::test]
fn browser_annotation_wraps_above_footer(cx: &mut TestAppContext) {
    use gpui::{ExternalPaths, FileDropEvent, InputEvent, ParentElement as _, Styled as _, px};
    struct Preview(gpui::AnyView);
    impl gpui::Render for Preview {
        fn render(&mut self, _: &mut gpui::Window, _: &mut gpui::Context<Self>) -> impl gpui::IntoElement {
            gpui::div().w(px(760.)).h(px(650.)).child(self.0.clone())
        }
    }
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let root = staged.wrapper("mods/browser", r#"
        this.start = () => {};
        this.page.inspecting = true;
        this.tab.devicePreview = true;
        this.tab.device = { ...this.tab.device, width: 240, height: 480, scale: 1 };
        const pin = { id: "test", kind: "element", tag: "textarea", url: this.page.url,
            rect: { x: 20, y: 30, width: 120, height: 28 }, note: "" };
        this.editNote(pin, this.currentSpace(), false);
        this.setDesignAnchor(this.draft, { element: pin, viewport: this.tab.device });
        this.noteContext().feedback = { text: "Note queued. Your newer edit is still a draft." };
        "#);
    let runtime = ShellRuntime::new_isolated().unwrap();
    let values = fixture(true, props(), updates("current", "current"));
    gpui_shell::policy::set_default(Policy::new().with_storage_path(staged.0.join("store.json"))
        .with_capabilities(Capabilities::new().storage(true).read_roots([staged.0.clone()]))
        .with_host_module(module(values, Rc::default())).unwrap());
    let context = cx.add_empty_window();
    let _view = context.update(|window, cx| {
        let root = runtime.try_load(&root, window, cx).unwrap();
        let content = root.read(cx).content().clone();
        window.replace_root(cx, |_, _| Preview(content));
        root
    });
    gpui_shell::policy::set_default(Policy::new());
    let measure = |context: &mut gpui::VisualTestContext| {
        // Allow the preview size, wrapped rows and anchor placement to settle.
        for _ in 0..3 {
            context.update(|window, cx| window.draw(cx).clear(cx));
            context.run_until_parked();
        }
        context.update(|window, _| {
            let scale = window.scale_factor();
            // A 240px page leaves 7px on each side. The 226px card has a 1px
            // border, 12px padding and a 24px close button with an 8px gap.
            let quads = window.painted_quads();
            let bounds = |width: f32| quads.iter().find(|q| (q.bounds.size.width.0 / scale - width).abs() < 1.).unwrap().bounds;
            let (card, field) = (bounds(226.), bounds(168.));
            // The reference tray shares the divider's horizontal margins.
            let divider = quads.iter().find(|q| {
                (q.bounds.size.width.0 / scale - 200.).abs() < 1.
                    && (q.bounds.size.height.0 / scale - 1.).abs() < 0.5
            }).expect("missing footer divider").bounds;
            assert!(divider.origin.y.0 - field.bottom().0 >= 18. * scale, "no room for the draft notice: {field:?}, {divider:?}");
            assert!(card.bottom().0 - divider.origin.y.0 >= 56. * scale, "footer clipped");
            (card.size.height.0 / scale, field.size.height.0 / scale, field.center().map(|v| px(v.0 / scale)))
        })
    };
    let short = measure(context);
    // A single unbroken word fits the old 420px estimate but wraps next to
    // the inline token in the actual device preview.
    context.simulate_input(&"W".repeat(29));
    let wrapped = measure(context);
    assert!(wrapped.1 >= short.1 + 20., "field did not grow: {short:?} -> {wrapped:?}");
    assert_eq!(wrapped.0 - short.0, wrapped.1 - short.1);
    context.simulate_keystrokes(&vec!["backspace"; 29].join(" "));
    assert_eq!(measure(context), short);

    // A file coming from outside the window can follow keyboard input directly.
    // The target grows independently of the measured editor. A near miss
    // reveals it, but only the colored card can receive a drop.
    let target = |window: &gpui::Window| {
        let scale = window.scale_factor();
        window.painted_quads().iter().find(|q| {
            (q.bounds.size.width.0 / scale - 254.).abs() < 1.
                && (q.bounds.size.height.0 / scale - (short.0 + 28.)).abs() < 1.
                && q.border_color.a > 0.9 && q.border_widths.top.0 > 0.
        }).map(|q| (q.bounds.map(|v| px(v.0 / scale)), q.border_widths.top.0 / scale))
    };
    let paths = ExternalPaths(["/tmp/a design.png", "/tmp/reference.css"].into_iter().map(Into::into).collect());
    let position = short.2;
    context.update(|window, cx| {
        cx.set_reduce_motion(false);
        assert!(target(window).is_none());
        window.dispatch_event(FileDropEvent::Entered { position, paths: paths.clone() }.to_platform_input(), cx);
        window.draw(cx).clear(cx);
        assert!(target(window).is_none(), "target jumped straight to full size");
    });
    context.executor().advance_clock(std::time::Duration::from_millis(50));
    context.update(|window, cx| {
        window.draw(cx).clear(cx);
        let scale = window.scale_factor();
        assert!(window.painted_quads().iter().any(|q| {
            (228.0..253.0).contains(&(q.bounds.size.width.0 / scale))
                && q.border_widths.top.0 >= 2. * scale && q.border_color.a > 0.9
        }), "missing intermediate frame");
    });
    context.executor().advance_clock(std::time::Duration::from_millis(120));
    let bounds = context.update(|window, cx| {
        window.draw(cx).clear(cx);
        let (bounds, border) = target(window).expect("missing expanded target");
        assert_eq!(border, 2.);
        window.dispatch_event(FileDropEvent::Pending { position: gpui::point(px(5.), px(5.)) }.to_platform_input(), cx);
        window.draw(cx).clear(cx);
        assert!(target(window).is_none(), "target stuck after leaving the editor");
        cx.set_reduce_motion(true);
        window.dispatch_event(FileDropEvent::Pending { position }.to_platform_input(), cx);
        window.draw(cx).clear(cx);
        assert!(target(window).is_some());
        window.dispatch_event(FileDropEvent::Exited.to_platform_input(), cx);
        window.draw(cx).clear(cx);
        assert!(target(window).is_none(), "target stuck after cancelling the drag");
        bounds
    });
    let center = bounds.center();
    for position in [
        gpui::point(bounds.left() - px(2.), center.y),
        gpui::point(bounds.right() + px(2.), center.y),
        gpui::point(center.x, bounds.top() - px(2.)),
        gpui::point(center.x, bounds.bottom() + px(2.)),
    ] {
        context.update(|window, cx| {
            window.dispatch_event(FileDropEvent::Entered { position, paths: paths.clone() }.to_platform_input(), cx);
            window.draw(cx).clear(cx);
            assert_eq!(target(window).expect("missing approach cue").1, 1.);
            window.dispatch_event(FileDropEvent::Submit { position }.to_platform_input(), cx);
        });
        assert_eq!(measure(context), short, "near miss changed the draft");
    }
    context.update(|window, cx| {
        let position = gpui::point(center.x, bounds.bottom() - px(6.));
        window.dispatch_event(FileDropEvent::Entered { position, paths }.to_platform_input(), cx);
        window.draw(cx).clear(cx);
        assert_eq!(target(window).expect("new area must accept files").1, 2.);
        window.dispatch_event(FileDropEvent::Submit { position }.to_platform_input(), cx);
    });
    context.run_until_parked();
    let dropped = measure(context);
    assert!(dropped.0 >= short.0 + 48., "missing reference rows: {short:?} -> {dropped:?}");
    assert_eq!(dropped.1, short.1, "paths should not be typed into the message");
}

#[gpui::test]
fn changes_panel_does_not_resize_itself_back_when_narrowed(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let mut values = fixture(true, Value::Null, updates("current", "current"));
    let mut layout: Node = serde_json::from_value(values.get("layout").unwrap().clone()).unwrap();
    let panel = layout.find_mut("panel").unwrap();
    panel.hidden = false;
    panel.size = Some(crate::layout::Size::Px { px: 450.0 });
    layout.select("panel-body", "changes");
    values.insert("layout".into(), serde_json::to_value(&layout).unwrap());
    let calls = Rc::new(RefCell::new(Calls::default()));
    let tree = describe_with_calls(cx, &staged, "mods/changes", values, None, calls.clone()).unwrap();
    assert!(tree.contains("Changes"), "{tree}");
    let resizes: Vec<_> = calls
        .borrow()
        .effects
        .iter()
        .filter(|(fn_name, args)| fn_name == "run" && args.first().and_then(Value::as_str) == Some("layout.resize"))
        .cloned()
        .collect();
    assert!(resizes.is_empty(), "narrowed changes panel should not force a layout.resize: {resizes:?}");
}

#[gpui::test]
fn local_state_and_overlay_initial_descriptions(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let start = Instant::now();
    let staged = Staged::new();
    for page in 1..=4 {
        let tree = describe(
            cx,
            &staged,
            "frame/welcome",
            true,
            props(),
            updates("current", "current"),
            Some(&format!("this.page = {page};")),
        )
        .unwrap();
        let expected = ["Kavex runs your terminals in the background", "Add your other machines", "Choose your panels", "Make it yours"][page - 1];
        assert!(tree.contains(expected), "welcome page {page}: {tree}");
    }
    for query in ["settings", "%note", "no-such-command"] {
        let tree = describe(
            cx,
            &staged,
            "frame/palette",
            true,
            props(),
            updates("current", "current"),
            Some(&format!("this.query = {query:?};")),
        )
        .unwrap();
        // The query sits in a native text field; what the list shows tells it apart.
        let expected = match query {
            "settings" => "Settings",
            "%note" => "Session notes",
            _ => "Nothing matches",
        };
        assert!(tree.contains(expected), "palette query {query}: {tree}");
    }
    // Reviewed overlay contract table, not extracted from arbitrary JS call sites.
    let scenarios = [
        ("mods/menu", json!({"tab":"pane","target":{"pane":"p1","terminal":"t1"}})),
        ("mods/menu", json!({"tab":"tab","target":{"id":"tab1","space":"s1"}})),
        ("mods/menu", json!({"tab":"space","target":{"id":"s1"}})),
        ("mods/tab-menu", json!({"tabs":["tab1"],"space":"s1","machine":null,"color":"ansi4","cwd":"/fixture/project"})),
        ("mods/tab-menu", json!({"tabs":["tab1"],"space":"s1","make":true})),
        ("mods/file-menu", json!({"from":"files","dir":true,"root":false,"local":true})),
        ("mods/file-menu", json!({"from":"files","dir":false,"root":false,"local":false})),
        ("mods/tab-drag", json!({})),
        ("mods/start", json!({})),
        ("mods/spaces", json!({"recent":true})),
        ("mods/workspace-chrome", json!({"footer":true})),
        ("mods/workspace-chrome", json!({"footerMenu":true})),
        ("mods/workspace-status", json!({"usage":true})),
        ("mods/workspace-status", json!({"awakeMenu":true})),
        ("mods/prompt", json!({"machines":true})),
        (
            "mods/confirm",
            json!({"title":"Close space?","command":{"name":"space.close","args":{"id":"s1"}}}),
        ),
        (
            "mods/toast",
            json!({"title":"Done","body":"Build complete","level":"success","action":{"name":"app.help"}}),
        ),
        ("mods/peek", json!({"terminal":"t1"})),
        ("mods/peek", json!({"terminal":"missing"})),
        ("mods/agents", json!({"notes":"selection","text":"Selected output"})),
        ("mods/agents", json!({"notes":"edit","text":"Selected output"})),
        ("mods/agents", json!({"notes":"browse"})),
        ("mods/worktree", json!({"space":"s1","action":"new"})),
        ("mods/worktree", json!({"space":"s1","action":"remove"})),
    ];
    let entries = staged.entries();
    for (entry, patch) in scenarios {
        assert!(entries.iter().any(|e| e == entry), "orphan scenario: {entry}");
        let mut p = props();
        p.as_object_mut().unwrap().extend(patch.as_object().unwrap().clone());
        describe(cx, &staged, entry, true, p, updates("current", "current"), None).unwrap();
    }
    eprintln!("Local-state/overlay cases, each twice: {:?}", start.elapsed());
}

#[gpui::test]
fn duplicate_element_negative_control(cx: &mut TestAppContext) {
    cx.update(gpui_shell::init);
    let staged = Staged::new();
    let dir = staged.0.join("negative");
    std::fs::create_dir(&dir).unwrap();
    std::fs::write(dir.join("main.js"), "import { View, div } from 'gpui-kit'; export default class Bad extends View { render() { const child = div().child('reused'); return div().child(div().child(child)).child(div().child(child)); } }").unwrap();
    let error = describe(cx, &staged, "negative", false, props(), updates("current", "current"), None).unwrap_err();
    assert!(format!("{error:#}").contains("already added to a parent"), "{error:#}");
}

#[test]
fn shipped_layouts_and_keys() {
    let staged = Staged::new();
    let mods: BTreeSet<_> = staged
        .entries()
        .into_iter()
        .filter_map(|p| p.strip_prefix("mods/").map(str::to_owned))
        .collect();
    let folder = Path::new(env!("CARGO_MANIFEST_DIR")).join("defaults/layouts");
    let mut layouts = BTreeSet::new();
    fn references(v: &Value, mods: &BTreeSet<String>) {
        match v {
            Value::Object(o) => {
                if let Some(Value::String(name)) = o.get("mod") {
                    assert!(mods.contains(name), "unknown layout mod {name}");
                }
                for v in o.values() {
                    references(v, mods);
                }
            }
            Value::Array(a) => {
                for v in a {
                    references(v, mods);
                }
            }
            _ => {}
        }
    }
    for entry in std::fs::read_dir(folder).unwrap() {
        let path = entry.unwrap().path();
        if path.extension().and_then(|e| e.to_str()) != Some("json") {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        serde_json::from_str::<Node>(&text).unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        references(&serde_json::from_str::<Value>(&text).unwrap(), &mods);
        layouts.insert(path.file_stem().unwrap().to_str().unwrap().to_owned());
    }
    assert_eq!(layouts, crate::window::shipped_layouts().into_iter().map(str::to_owned).collect());
    let mod_commands = ["ribbon.next", "tabs.group", "tabs.fold"];
    for text in [
        include_str!("../../defaults/keys.json"),
        include_str!("../../defaults/keys.macos.json"),
    ] {
        crate::keys::parse(text).unwrap();
        let sections: BTreeMap<String, BTreeMap<String, String>> = serde_json::from_str(text).unwrap();
        for bindings in sections.values() {
            for action in bindings.values() {
                let name = action.split(':').next().unwrap();
                if let Some(command) = crate::commands::find(name) {
                    let args = match action.split_once(':') {
                        Some((_, value)) => {
                            assert!(!command.args.is_empty(), "unexpected shipped key argument {action}");
                            crate::commands::shorthand(command, value)
                        }
                        None => Value::Null,
                    };
                    crate::commands::validate_args(command, &args).unwrap();
                    assert!(crate::commands::missing(command, &args).is_none(), "missing shipped key argument {action}");
                }
                assert!(
                    action == "terminal"
                        || action.starts_with("send:")
                        || crate::commands::COMMANDS.iter().any(|c| c.name == name)
                        || (mod_commands.contains(&name) && mods.contains(name.split('.').next().unwrap())),
                    "unknown shipped key action {action}"
                );
            }
        }
    }
}
