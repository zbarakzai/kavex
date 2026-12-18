//! The app's Browser surface and its private helper transport. Browser policy,
//! navigation chrome, notes and agent handoff stay in the Browser mod.

mod actions;
mod downloads;
mod local_files;
mod native_common;
mod surface;
#[cfg(all(test, any(windows, target_os = "linux")))]
mod input_tests;
#[cfg(test)]
mod tabs_tests;
#[cfg(target_os = "windows")]
mod webview2;
#[cfg(target_os = "windows")]
mod webview2_com;
#[cfg(target_os = "macos")]
mod webkit_macos;
#[cfg(target_os = "linux")]
mod cef_ffi;
#[cfg(target_os = "linux")]
mod cef_linux;

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::io::{BufRead, BufReader, BufWriter, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
#[cfg(any(target_os = "windows", target_os = "linux"))]
use std::sync::atomic::AtomicU8;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant};

use base64::Engine as _;
use gpui::{AnyElement, App, Window, div, prelude::*};
use gpui_shell::{ComponentArgs, HostError, HostModule, HostValue};
use serde::Deserialize;
use serde_json::{Value, json};

const MAX_LINE: u64 = 8 * 1024 * 1024;
const MAX_SIDE: u32 = 4096;
const MAX_CSS_WIDTH: u32 = 1600;
const MAX_CSS_HEIGHT: u32 = 1000;
const METHODS: &[&str] = &[
    "state",
    "navigate",
    "back",
    "forward",
    "reload",
    "history",
    "stop",
    "restart",
    "close",
    "inspect",
    "pick",
    "screenshot",
    "snapshot",
    "console",
    "network",
    "pointer",
    "key",
    "text",
];
const DEVTOOLS_SUFFIX: &str = ":devtools";
const DEVTOOLS_MOD_METHODS: &[&str] = &["devtoolsOpen", "devtoolsClose", "devtoolsInspect"];
/// Commands that only read the page keep working while the person has control.
const AGENT_READS: &[&str] = &["state", "history", "snapshot", "screenshot", "console", "network", "wait"];
/// Spaces whose Browser the person closed to agents: `{"<space id>": false}`, set by the Browser mod.
const AGENT_ACCESS: &str = "browser.agent-access";
/// How soon after "Leave" the same page's prompt for the navigation that replaced the first one comes.
const ASKS_AGAIN: Duration = Duration::from_secs(3);
const ACCESS_OFF: &str = "The person turned off agent access to Kavex's Browser for this space. \
    They can turn it back on in Browser options → Let agents use this browser.";
const TAKEN: &str = "The person took control of this page. Wait until they click Let agent continue \
    in the Browser, then try again. Reading commands (state, snapshot, screenshot, console, network) still work.";

type Reply = Result<Value, String>;
type Sender = async_channel::Sender<Reply>;
type Acquired = (gpui::Entity<surface::Surface>, Arc<Session>);

static SERVICE: Mutex<Option<Arc<Service>>> = Mutex::new(None);
static SESSIONS: Mutex<Vec<Arc<Session>>> = Mutex::new(Vec::new());
static RECENCY: AtomicU64 = AtomicU64::new(1);
static OPEN_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static SERVICE_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static ASK_SEQUENCE: AtomicU64 = AtomicU64::new(1);
static DISPLAY_SCALE_BITS: AtomicU32 = AtomicU32::new(1.0_f32.to_bits());

pub(super) fn note_display_scale(scale: f32) {
    if scale.is_finite() && (0.5..=4.0).contains(&scale) {
        DISPLAY_SCALE_BITS.store(scale.to_bits(), Relaxed);
    }
}

pub fn attach_window(window: &Window, cx: &mut App) {
    #[cfg(target_os = "windows")]
    webview2::attach_window(window, cx);
    #[cfg(target_os = "macos")]
    webkit_macos::attach_window(window, cx);
    #[cfg(target_os = "linux")]
    cef_linux::attach_window(window, cx);
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    let _ = (window, cx);
}

#[cfg(target_os = "linux")]
pub fn maybe_run_cef_helper(args: &[String]) -> Option<i32> {
    cef_linux::maybe_run_cef_helper(args)
}

pub fn has_native_surfaces() -> bool {
    #[cfg(target_os = "windows")]
    {
        webview2::has_visible_surfaces()
    }
    #[cfg(target_os = "macos")]
    {
        webkit_macos::has_visible_surfaces()
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos")))]
    {
        false
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub async fn capture_native_surfaces() -> Vec<native_common::CapturedSurface> {
    #[cfg(target_os = "windows")]
    {
        webview2::capture_visible_surfaces().await
    }
    #[cfg(target_os = "macos")]
    {
        webkit_macos::capture_visible_surfaces().await
    }
}

#[cfg(any(target_os = "windows", target_os = "macos"))]
pub fn composite_native_surfaces(
    gpui_image: image::RgbaImage,
    surfaces: Vec<native_common::CapturedSurface>,
) -> image::RgbaImage {
    native_common::composite_surfaces(gpui_image, surfaces)
}

/// The same [space, terminal or fallback tab] pair the shipped mods use.
pub type Owner = (String, Option<String>);

pub enum OpenSource {
    Person,
    Shell,
    Terminal,
}

thread_local! {
    static OPEN: std::cell::RefCell<HashMap<u64, VecDeque<Value>>> = Default::default();
    static OWNERS: std::cell::RefCell<HashMap<u64, Owner>> = Default::default();
    static VIEWS: std::cell::RefCell<HashMap<String, Acquired>> = Default::default();
}

pub fn open(copy: u64, url: &str, owner: &Owner, source: OpenSource, background: bool) {
    let value = json!({
        "url": url, "serial": OPEN_SEQUENCE.fetch_add(1, Relaxed) + 1,
        "localStartup": !matches!(source, OpenSource::Person),
        "byTerminal": matches!(source, OpenSource::Terminal),
        "owner": owner, "background": background,
    });
    OPEN.with_borrow_mut(|open| open.entry(copy).or_default().push_back(value));
    // The copy drains all pending opens at startup or on a wakeup. A signal
    // on the active tab suffices even if the target has no session yet.
    if let Some(session) = all_sessions()
        .into_iter()
        .find(|s| s.copy == copy && s.selected.load(Relaxed))
    {
        session.event("open", Value::Null);
    }
}

pub(crate) fn serve_local_html(path: &Path) -> Result<String, String> {
    local_files::serve_html_file(path)
}

pub fn opening(copy: u64) -> Option<Value> {
    OPEN.with_borrow_mut(|open| open.get_mut(&copy)?.pop_front())
}

pub fn attach(module: HostModule, copy: u64, allowed: bool) -> HostModule {
    module
        .component("BrowserSurface", move |args, _window, cx| {
            if !allowed {
                return div().into_any_element();
            }
            view(copy, args, cx)
        })
        .function("browserActivate", move |args| {
            if !allowed {
                return Err(HostError::new("Browser is available to the Browser mod."));
            }
            activate_session(copy, args.string(0)?, crate::mods::copy_is_shown(copy))
                .map(HostValue::Str)
                .map_err(HostError::new)
        })
        .function("browserRelease", move |args| {
            if !allowed {
                return Err(HostError::new("Browser is available to the Browser mod."));
            }
            let key = session_key(copy, args.string(0)?).map_err(HostError::new)?;
            if let Some(session) = find(&key) {
                release(&session);
                crate::mods::request(crate::mods::Request::BrowserRelease { key });
            }
            Ok(HostValue::Null)
        })
        .function("browserFocus", move |args| {
            if allowed {
                crate::mods::request(crate::mods::Request::BrowserFocus {
                    copy,
                    id: args.string(0)?.to_owned(),
                });
            }
            Ok(HostValue::Null)
        })
        .function("browserRegion", move |args| {
            if !allowed {
                return Err(HostError::new("Browser is available to the Browser mod."));
            }
            let session = get(copy, args.string(0)?).map_err(HostError::new)?;
            let enabled = args
                .get(1)
                .and_then(HostValue::as_bool)
                .ok_or_else(|| HostError::new("Browser region mode needs a boolean"))?;
            session.region.store(enabled, Relaxed);
            if enabled {
                session
                    .highlight
                    .lock()
                    .unwrap()
                    .apply(&json!({"kind":"clear"}), true);
                session.input("pointer", json!({"kind":"clear","x":0,"y":0}));
            }
            let _ = session.frames.0.try_send(FrameUpdate::Redraw);
            Ok(HostValue::Null)
        })
        .async_function("browserRequest", move |args| {
            if !allowed {
                return Err(HostError::new("Browser is available to the Browser mod."));
            }
            let id = args.string(0)?.to_owned();
            let session = get(copy, &id).map_err(HostError::new)?;
            let method = args.string(1)?.to_owned();
            if !matches!(method.as_str(), "adopt" | "annotations" | "emulation" | "zoom" | "find" | "clearData" | "dialog" | "control" | "appearance" | "agentReply" | "downloads" | "download")
                && !DEVTOOLS_MOD_METHODS.contains(&method.as_str())
            {
                validate_method(&method).map_err(HostError::new)?;
            }
            let mut params = args
                .get(2)
                .map(crate::mods::from_host)
                .unwrap_or(Value::Null);
            if let Some(schemes) = params.as_object_mut().and_then(|p| p.remove("schemes")) {
                *session.schemes.lock().unwrap() = schemes;
            }
            if method == "navigate" {
                let forwards = params.as_object_mut().and_then(|p| p.remove("forwards"));
                *session.forwards.lock().unwrap() = forwards
                    .and_then(|forwards| serde_json::from_value(forwards).ok())
                    .unwrap_or_default();
                // A background tab isn't activated for display, so the Browser
                // mod returns the owner captured when its open was dispatched.
                let owner = params.as_object_mut().and_then(|p| p.remove("owner"));
                if params["localStartup"] == true && let Some(key) = owner {
                    let owner = serde_json::from_value(key)
                        .map_err(|_| HostError::new("invalid Browser owner"))?;
                    session.open_for(owner).map_err(HostError::new)?;
                    params["_ownerOpen"] = json!(true);
                } else {
                    session.agent_open.store(false, Relaxed);
                    session.release_agent();
                }
            }
            Ok(async move {
                if let Some(reply) = downloads::request(&method, &params) {
                    return reply.map(|value| crate::mods::to_host(&value)).map_err(HostError::new);
                }
                if method == "agentReply" {
                    session.answer(&params);
                    return Ok(HostValue::Null);
                }
                let device = (method == "emulation").then(|| params.clone());
                let mut value = match method.as_str() {
                    "dialog" => session.answer_dialog(params["accept"] == true, params["text"].as_str()).await,
                    "control" => Ok(session.hand_over(params["paused"] == true)),
                    _ => session.request(&method, params).await,
                }
                .map_err(HostError::new)?;
                if let Some(params) = device {
                    session.note_device(&params);
                }
                if method == "state" && value.is_object() {
                    value["dialog"] = session.dialog.lock().unwrap().clone();
                    value["agent"] = session.agent.lock().unwrap().clone();
                }
                if method == "devtoolsOpen" {
                    let surface_id = format!("{id}{DEVTOOLS_SUFFIX}");
                    return Ok(crate::mods::to_host(&json!({"surfaceId":surface_id})));
                }
                Ok(crate::mods::to_host(&value))
            })
        })
        .async_function("browserNextEvent", move |args| {
            if !allowed {
                return Err(HostError::new("Browser is available to the Browser mod."));
            }
            let session = get(copy, args.string(0)?).map_err(HostError::new)?;
            Ok(async move {
                session
                    .next_event()
                    .await
                    .map(|v| crate::mods::to_host(&v))
                    .map_err(|_| HostError::new("the browser preview closed"))
            })
        })
}

pub fn focus(copy: u64, id: &str, window: &mut Window, cx: &mut App) {
    if !crate::mods::copy_is_shown(copy) {
        return;
    }
    if let Some(view) = VIEWS.with_borrow(|views| {
        views
            .get(&format!("{copy}-{id}"))
            .filter(|(_, session)| {
                session.shown.load(Relaxed)
                    && (!id.ends_with(DEVTOOLS_SUFFIX) || session.dock.open.load(Relaxed))
            })
            .map(|(view, _)| view.clone())
    }) {
        view.update(cx, |surface, cx| surface.focus(window, cx));
    }
}

pub(crate) fn return_focus_to_host(window: &Window) {
    #[cfg(target_os = "macos")]
    if webkit_macos::is_enabled()
        && let Some(host_view) = webkit_macos::window_host_view(window)
    {
        webkit_macos::return_focus_to_host(host_view);
    }
    #[cfg(target_os = "windows")]
    if webview2::is_enabled()
        && let Some(hwnd) = webview2::window_hwnd(window)
    {
        webview2::return_focus_to_host(hwnd);
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let _ = window;
}

fn view(copy: u64, args: ComponentArgs<'_>, cx: &mut App) -> AnyElement {
    let dock_id = args.id().strip_suffix(DEVTOOLS_SUFFIX);
    let dock = dock_id.is_some();
    let session = if let Some(owner) = dock_id {
        session_key(copy, owner)
            .ok()
            .and_then(|key| find(&key))
            .filter(|session| session.dock.open.load(Relaxed))
    } else {
        get(copy, args.id()).ok()
    };
    let Some(session) = session else {
        return div().into_any_element();
    };
    let view_key = if dock {
        format!("{}{DEVTOOLS_SUFFIX}", session.key)
    } else {
        session.key.clone()
    };
    VIEWS.with_borrow_mut(|views| {
        let (entity, _) = views.entry(view_key).or_insert_with(|| {
            let state = session.clone();
            (cx.new(|cx| surface::Surface::new(state, dock, cx)), session)
        });
        entity.clone().into_any_element()
    })
}

fn activate_session(copy: u64, id: &str, shown: bool) -> Result<String, String> {
    let session = get(copy, id)?;
    let owner = OWNERS.with_borrow(|owners| owners.get(&copy).cloned());
    if let Some(owner) = owner.as_ref() {
        session.owner.get_or_init(|| owner.clone());
    }
    select(&session, shown && session.owner.get() == owner.as_ref());
    // The old selected tab might have closed before processing its wakeup.
    if OPEN.with_borrow(|open| open.get(&copy).is_some_and(|queue| !queue.is_empty())) {
        session.event("open", Value::Null);
    }
    Ok(session.key.clone())
}

fn session_key(copy: u64, id: &str) -> Result<String, String> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err("invalid browser preview ID".into());
    }
    Ok(format!("{copy}-{id}"))
}

fn get(copy: u64, id: &str) -> Result<Arc<Session>, String> {
    let key = session_key(copy, id)?;
    let mut sessions = SESSIONS.lock().unwrap();
    if let Some(found) = sessions.iter().find(|s| s.key == key) {
        return Ok(found.clone());
    }
    let session = Arc::new(Session {
        key,
        copy,
        owner: OnceLock::new(),
        agent_open: AtomicBool::new(false),
        selected: AtomicBool::new(false),
        front: AtomicBool::new(false),
        shown: AtomicBool::new(false),
        retired: Mutex::new(false),
        generation: AtomicU64::new(0),
        recent: AtomicU64::new(0),
        #[cfg(test)]
        inputs: Mutex::default(),
        viewport: Mutex::new(None),
        emulation: Mutex::new(Value::Null),
        emulation_state: Mutex::new(EmulationState::default()),
        emulation_layout: Mutex::new(None),
        device: Mutex::new(Value::Null),
        schemes: Mutex::new(Value::Null),
        asks: Mutex::default(),
        ruler_guides: Mutex::new(surface::RulerGuides::default()),
        events: async_channel::bounded(64),
        frames: async_channel::bounded(1),
        dock: Dock {
            open: AtomicBool::new(false),
            epoch: AtomicU64::new(0),
            viewport: Mutex::new(None),
            sent_viewport: Mutex::new(None),
            frames: async_channel::bounded(1),
        },
        state: Mutex::new(Value::Null),
        forwards: Mutex::default(),
        dialog: Mutex::new(Value::Null),
        dialog_waits: Mutex::default(),
        leaving: Mutex::default(),
        agent: Mutex::new(Value::Null),
        highlight: Mutex::new(surface::Highlight::default()),
        region: AtomicBool::new(false),
        #[cfg(any(target_os = "windows", target_os = "linux"))]
        native_cursor: AtomicU8::new(0),
    });
    sessions.push(session.clone());
    Ok(session)
}

fn select(session: &Session, copy_shown: bool) {
    for previous in all_sessions()
        .into_iter()
        .filter(|s| s.copy == session.copy && s.key != session.key)
    {
        if previous.owner.get() == session.owner.get() {
            previous.agent_open.store(false, Relaxed);
            previous.front.store(false, Relaxed);
        }
        if previous.selected.swap(false, Relaxed) {
            previous.update_visibility(false);
        }
    }
    session.selected.store(true, Relaxed);
    session.front.store(true, Relaxed);
    session.update_visibility(copy_shown);
    session.touched();
}

pub fn visible(
    copies: &std::collections::HashSet<u64>,
    owners: HashMap<u64, Owner>,
    dock: Option<u64>,
) {
    for session in all_sessions() {
        session.sync_visibility(
            owners.get(&session.copy),
            copies.contains(&session.copy),
            dock == Some(session.copy),
        );
    }
    OWNERS.set(owners);
}

fn all_sessions() -> Vec<Arc<Session>> {
    SESSIONS.lock().unwrap().clone()
}

fn find(key: &str) -> Option<Arc<Session>> {
    SESSIONS
        .lock()
        .unwrap()
        .iter()
        .find(|s| s.key == key)
        .cloned()
}

fn native_engine() -> bool {
    #[cfg(target_os = "windows")]
    let native = webview2::is_enabled();
    #[cfg(target_os = "macos")]
    let native = webkit_macos::is_enabled();
    #[cfg(target_os = "linux")]
    let native = cef_linux::is_enabled();
    native
}

fn release(session: &Session) {
    // Serialize retirement with request submission. A request that already
    // captured this session cannot recreate its page after the queued close.
    let mut retired = session.retired.lock().unwrap();
    *retired = true;
    session.shown.store(false, Relaxed);
    session.agent_open.store(false, Relaxed);
    session.clear_highlight();
    #[cfg(target_os = "windows")]
    if webview2::is_enabled() {
        webview2::close_session(&session.key);
    }
    #[cfg(target_os = "macos")]
    if webkit_macos::is_enabled() {
        webkit_macos::close_session(&session.key);
    }
    #[cfg(target_os = "linux")]
    if cef_linux::is_enabled() {
        cef_linux::close_session(&session.key);
    }
    if let Some(service) = session.connected() {
        let _ = service.send_control(&session.key, "visibility", json!({"visible":false}));
        let _ = service.send_control(&session.key, "close", Value::Null);
    }
    session.generation.store(0, Relaxed);
    session.events.0.close();
    session.frames.0.close();
    session.dock.open.store(false, Relaxed);
    session.dock.epoch.fetch_add(1, Relaxed);
    session.dock.frames.0.close();
    SESSIONS.lock().unwrap().retain(|s| s.key != session.key);
}

pub fn release_view(key: &str, window: &mut Window, cx: &mut App) {
    for key in [key, &format!("{key}{DEVTOOLS_SUFFIX}")] {
        if let Some((view, _)) = VIEWS.with_borrow_mut(|views| views.remove(key)) {
            view.update(cx, |view, _| view.release_frame(window));
        }
    }
}

pub fn close_copy(copy: u64, window: &mut Window, cx: &mut App) {
    VIEWS.with_borrow_mut(|views| {
        views.retain(|_, (view, session)| {
            if session.copy != copy {
                return true;
            }
            view.update(cx, |view, _| view.release_frame(window));
            false
        })
    });
    for session in all_sessions().into_iter().filter(|s| s.copy == copy) {
        release(&session);
    }
    OPEN.with_borrow_mut(|open| open.remove(&copy));
    OWNERS.with_borrow_mut(|owners| owners.remove(&copy));
}

pub fn shutdown() {
    shutdown_inner(None);
}

/// Shuts down active browser backends and waits up to `timeout` for any helper
/// process tree to exit so install-directory handles are released before swap.
pub fn shutdown_sync(timeout: Duration) {
    shutdown_inner(Some(timeout));
}

fn shutdown_inner(sync_timeout: Option<Duration>) {
    #[cfg(target_os = "windows")]
    if webview2::is_enabled() {
        webview2::shutdown();
    }
    #[cfg(target_os = "macos")]
    if webkit_macos::is_enabled() {
        webkit_macos::shutdown();
    }
    #[cfg(target_os = "linux")]
    if cef_linux::is_enabled() {
        if let Some(timeout) = sync_timeout {
            cef_linux::shutdown_sync(timeout);
        } else {
            cef_linux::shutdown();
        }
    }
    downloads::abandon();
    if let Some(service) = SERVICE.lock().unwrap().take() {
        service.write.close();
        service.decoder.close();
        let finish = move |timeout: Duration| {
            let mut child = service.child.lock().unwrap();
            terminate_helper_process(&mut child, timeout);
        };
        if let Some(timeout) = sync_timeout {
            finish(timeout);
        } else {
            std::thread::spawn(move || finish(Duration::from_secs(5)));
        }
    }
}

fn terminate_helper_process(child: &mut Child, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if child.try_wait().ok().flatten().is_some() {
            return;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    #[cfg(windows)]
    {
        // Terminate child Chromium processes spawned by Node.js so they release
        // handles inside the install directory before an update swaps folders.
        let pid = child.id().to_string();
        let _ = crate::spawn::command(crate::update::system("taskkill"))
            .args(["/F", "/T", "/PID", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn agents_allowed(owner: &Owner) -> bool {
    crate::mods::shared(AGENT_ACCESS).is_none_or(|access| access[&owner.0] != false)
}

/// `browser.open` from a Kavex terminal moves its Browser as an agent's
/// `navigate` does, so the person's access and Take control choices hold too.
pub fn agent_may_open(owner: &Owner) -> Result<(), String> {
    if !agents_allowed(owner) {
        return Err(ACCESS_OFF.into());
    }
    let taken = all_sessions().iter().any(|session| {
        session.front.load(Relaxed)
            && session.owner.get() == Some(owner)
            && session.agent.lock().unwrap()["paused"] == true
    });
    if taken { Err(TAKEN.into()) } else { Ok(()) }
}

pub async fn agent(
    method: &str,
    params: Value,
    owner: Option<&Owner>,
    timer: &gpui::BackgroundExecutor,
) -> Reply {
    if owner.is_some_and(|owner| !agents_allowed(owner)) {
        return Err(ACCESS_OFF.into());
    }
    let sessions = all_sessions();
    if matches!(method, "list" | "downloads") {
        let listed = sessions.iter().filter(|s| {
            s.available_to(owner)
                && s.owner.get().is_none_or(agents_allowed)
                && s.state.lock().unwrap()["url"].as_str().is_some_and(local_address)
        });
        if method == "downloads" {
            let visible: Vec<&str> = listed.map(|s| s.key.as_str()).collect();
            return Ok(downloads::for_agent(owner, &visible, params["session"].as_str()));
        }
        return Ok(listed
            .map(|s| {
                let state = s.remote_view(s.state.lock().unwrap().clone());
                json!({"session":s.key,"state":state,"dialog":s.dialog.lock().unwrap().clone()})
            })
            .collect());
    }
    if method != "dialog" {
        validate_agent_method(method)?;
    }
    let session = agent_target(&sessions, params["session"].as_str(), owner)
        .ok_or("no active Browser preview; open a local page in Kavex first")?;
    if session.owner.get().is_some_and(|owner| !agents_allowed(owner)) {
        return Err(ACCESS_OFF.into());
    }
    if method == "navigate" && !params["url"].as_str().is_some_and(local_address) {
        return Err("agent browser commands are limited to localhost previews".into());
    }
    let action = params["action"].as_str();
    if method == "dialog" && action.is_none() {
        return Ok(json!({"dialog": session.dialog.lock().unwrap().clone()}));
    }
    if !AGENT_READS.contains(&method) {
        session.take_turn(owner)?;
    }
    if method == "dialog" {
        return match action {
            Some(action @ ("accept" | "dismiss")) => {
                let text = params["text"].as_str().map(str::to_owned);
                session.answer_dialog(action == "accept", text.as_deref()).await
            }
            _ => Err("Use kavex browser dialog accept [text] or kavex browser dialog dismiss.".into()),
        };
    }
    let mut params = params.as_object().cloned().unwrap_or_default();
    params.remove("session");
    // Never trust a caller-provided override of backend visibility checks.
    let access = json!({
        "localOnly": true,
        "_ownerOpen": owner.is_some() && session.agent_open.load(Relaxed),
    });
    if matches!(method, "resize" | "appearance") {
        actions::refuse_during_design_mode(session)?;
        session.ask_mod(method, params, timer).await?;
        return Ok(session.view(actions::page_size(session, &access, method == "resize", timer).await));
    }
    if let Some(url) = params.get("url").and_then(Value::as_str) {
        let url = session.local_url(url);
        params.insert("url".into(), json!(url));
    }
    params.extend(access.as_object().cloned().unwrap_or_default());
    let reply = if actions::handles(method) {
        actions::run(session, method, params, timer).await
    } else if matches!(method, "navigate" | "back" | "forward" | "reload") {
        actions::navigate(session, method, Value::Object(params), timer).await
    } else if method == "screenshot" {
        actions::unless_dialog(session, session.request(method, Value::Object(params))).await
    } else {
        let mut reply = session.request(method, Value::Object(params)).await;
        if method == "state"
            && let Ok(reply) = &mut reply
            && reply.is_object()
        {
            let view = session.view(actions::page_size(session, &access, false, timer).await);
            reply["dialog"] = session.dialog.lock().unwrap().clone();
            reply["viewport"] = view["viewport"].clone();
            reply["colorScheme"] = view["colorScheme"].clone();
        }
        reply
    };
    reply.map(|value| session.remote_view(value))
}

/// A port of another machine that herdr-core forwards to `localhost:port`
/// here, as the Browser mod opened it for a space on that machine.
#[derive(Deserialize)]
struct Forward {
    machine: String,
    port: u16,
    remote: String,
}

/// A forwarded page's address on its machine (`remote` replaces the local
/// host and port), and that machine.
fn forwarded(url: &str, forwards: &[Forward]) -> Option<(String, String)> {
    if !local_address(url) {
        return None;
    }
    let (scheme, rest) = url.split_once("://")?;
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let port: u16 = rest[..end].rsplit_once(':')?.1.parse().ok()?;
    let forward = forwards.iter().find(|f| f.port == port)?;
    Some((format!("{scheme}://{}{}", forward.remote, &rest[end..]), forward.machine.clone()))
}

fn agent_target<'a>(
    sessions: &'a [Arc<Session>],
    asked: Option<&str>,
    owner: Option<&Owner>,
) -> Option<&'a Arc<Session>> {
    sessions
        .iter()
        .filter(|session| {
            session.available_to(owner)
                && asked.is_none_or(|key| key == session.key)
                && session.state.lock().unwrap()["url"]
                    .as_str()
                    .is_some_and(local_address)
        })
        .max_by_key(|session| session.recent.load(Relaxed))
}

pub fn local_address(url: &str) -> bool {
    let Some((scheme, rest)) = url.split_once("://") else {
        return false;
    };
    if !matches!(scheme, "http" | "https") {
        return false;
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or_default();
    if authority.contains(['@', '\\']) {
        return false;
    }
    let (host, suffix) = if let Some(suffix) = authority.strip_prefix("[::1]") {
        ("[::1]", suffix)
    } else {
        let split = authority.find(':').unwrap_or(authority.len());
        authority.split_at(split)
    };
    (host.eq_ignore_ascii_case("localhost") || matches!(host, "127.0.0.1" | "[::1]"))
        && (suffix.is_empty()
            || suffix
                .strip_prefix(':')
                .is_some_and(|port| port.parse::<u16>().is_ok()))
}

/// Design Mode is the person's: an agent that could leave it could also lift
/// the refusal that protects their annotations.
fn validate_agent_method(method: &str) -> Result<(), String> {
    match method {
        "inspect" => Err("Design Mode is the person's to turn on and off.".into()),
        "resize" | "appearance" => Ok(()),
        _ if actions::handles(method) => Ok(()),
        _ => validate_method(method),
    }
}

fn validate_method(method: &str) -> Result<(), String> {
    METHODS
        .contains(&method)
        .then_some(())
        .ok_or_else(|| format!("unknown browser operation {method:?}"))
}

#[derive(Clone)]
struct Frame {
    image: Arc<gpui::RenderImage>,
    css_size: (u32, u32),
    emulated: bool,
    visual_scale: f32,
}

enum FrameUpdate {
    Image(Frame),
    Redraw,
    Clear,
}

#[derive(Clone, Copy, PartialEq)]
struct Viewport {
    width: u32,
    height: u32,
    scale: f32,
}

#[derive(Clone, Copy, PartialEq)]
struct Rect {
    x: f32,
    y: f32,
    width: f32,
    height: f32,
}

#[derive(Clone, Copy, Default, PartialEq)]
pub(super) struct EmulationState {
    pub(super) enabled: bool,
    pub(super) size: Option<(u32, u32)>,
    pub(super) scale: Option<f32>,
    pub(super) rulers: bool,
    pub(super) touch: bool,
}

impl EmulationState {
    fn from_value(v: &Value) -> Self {
        let enabled = v["enabled"] == true;
        let size = if enabled {
            v["width"]
                .as_u64()
                .zip(v["height"].as_u64())
                .map(|(w, h)| (w as u32, h as u32))
        } else {
            None
        };
        let scale = v["scale"].as_f64().map(|value| value as f32);
        Self {
            enabled,
            size,
            scale,
            rulers: size.is_some() && v["rulers"] == true,
            touch: size.is_some() && v["touch"] == true,
        }
    }
}

struct Session {
    #[cfg(test)]
    inputs: Mutex<Vec<(String, Value)>>,
    key: String,
    copy: u64,
    // Each mod tab stays with its original owner, even when another terminal
    // is selected. Only a terminal-initiated open can keep working offscreen.
    owner: OnceLock<Owner>,
    agent_open: AtomicBool,
    recent: AtomicU64,
    selected: AtomicBool,
    // Its owner's chosen tab, kept while the mod shows another owner.
    front: AtomicBool,
    shown: AtomicBool,
    retired: Mutex<bool>,
    generation: AtomicU64,
    viewport: Mutex<Option<Viewport>>,
    emulation: Mutex<Value>,
    emulation_state: Mutex<EmulationState>,
    emulation_layout: Mutex<Option<(Viewport, Rect)>>,
    // The device preview the Browser mod last applied ({width, height, device}), or null.
    device: Mutex<Value>,
    // The color scheme of each host that doesn't follow the system, as this tab loads it: the
    // engines set it before a page loads, however the navigation started.
    schemes: Mutex<Value>,
    // Agent resize and appearance requests waiting for the Browser mod, in order.
    asks: Mutex<BTreeMap<u64, Ask>>,
    ruler_guides: Mutex<surface::RulerGuides>,
    events: (async_channel::Sender<Value>, async_channel::Receiver<Value>),
    frames: (
        async_channel::Sender<FrameUpdate>,
        async_channel::Receiver<FrameUpdate>,
    ),
    state: Mutex<Value>,
    // Agents see and give the other machine's address of a forwarded page.
    forwards: Mutex<Vec<Forward>>,
    // The page's open alert, confirm, prompt or beforeunload ({kind, message, defaultText, url}), or null.
    dialog: Mutex<Value>,
    // Closed whenever `dialog` changes.
    dialog_waits: Mutex<Vec<async_channel::Sender<()>>>,
    // When a navigation answered "Leave" to a beforeunload prompt.
    leaving: Mutex<Option<Instant>>,
    // The agent driving this page ({terminal, paused}), or null; `paused` while the person has control.
    agent: Mutex<Value>,
    dock: Dock,
    highlight: Mutex<surface::Highlight>,
    region: AtomicBool,
    #[cfg(any(target_os = "windows", target_os = "linux"))]
    native_cursor: AtomicU8,
}

struct Ask {
    // What the Browser mod is told, until it takes it.
    event: Option<Value>,
    sender: Sender,
}

struct Dock {
    open: AtomicBool,
    epoch: AtomicU64,
    viewport: Mutex<Option<Viewport>>,
    sent_viewport: Mutex<Option<Viewport>>,
    frames: (
        async_channel::Sender<FrameUpdate>,
        async_channel::Receiver<FrameUpdate>,
    ),
}

impl Session {
    fn open_for(&self, owner: Owner) -> Result<(), String> {
        if self.owner.get_or_init(|| owner.clone()) != &owner {
            return Err("the Browser preview belongs to another terminal".into());
        }
        self.agent_open.store(true, Relaxed);
        Ok(())
    }

    fn available_to(&self, owner: Option<&Owner>) -> bool {
        if self.generation.load(Relaxed) == 0 {
            return false;
        }
        match owner {
            // An external shell retains the visible-only behavior.
            None => self.shown.load(Relaxed),
            Some(owner) => {
                self.owner.get() == Some(owner)
                    && (self.shown.load(Relaxed) || self.agent_open.load(Relaxed))
            }
        }
    }

    fn touched(&self) {
        self.recent.store(RECENCY.fetch_add(1, Relaxed), Relaxed);
    }

    fn remote_view(&self, mut value: Value) -> Value {
        let forwards = self.forwards.lock().unwrap();
        if let Some((url, machine)) = value["url"].as_str().and_then(|url| forwarded(url, &forwards)) {
            value["url"] = json!(url);
            value["machine"] = json!(machine);
        }
        value
    }

    /// `navigate --url` and `wait --url` name the other machine's address.
    fn local_url(&self, url: &str) -> String {
        for f in self.forwards.lock().unwrap().iter() {
            if let Some(at) = url.find(&f.remote)
                && !url[at + f.remote.len()..].starts_with(|c: char| c == ':' || c.is_ascii_digit())
            {
                return format!("{}localhost:{}{}", &url[..at], f.port, &url[at + f.remote.len()..]);
            }
        }
        url.to_owned()
    }

    /// An agent's command that changes the page: refused while the person has
    /// control, otherwise the Browser shows that this agent is using the page.
    fn take_turn(&self, owner: Option<&Owner>) -> Result<(), String> {
        let mut agent = self.agent.lock().unwrap();
        if agent["paused"] == true {
            return Err(TAKEN.into());
        }
        let next = json!({"terminal": owner.and_then(|owner| owner.1.clone()), "paused": false});
        if *agent != next {
            *agent = next.clone();
            drop(agent);
            self.event("agent", next);
        }
        Ok(())
    }

    /// Take control (`paused`) or let the agent continue, from the Browser's bar.
    fn hand_over(&self, paused: bool) -> Value {
        let mut agent = self.agent.lock().unwrap();
        if agent.is_null() || agent["paused"] == paused {
            return agent.clone();
        }
        agent["paused"] = json!(paused);
        let value = agent.clone();
        drop(agent);
        self.event("agent", value.clone());
        value
    }

    /// The person entered an address: the page is theirs again, unless they
    /// took control, which only they hand back.
    fn release_agent(&self) {
        let mut agent = self.agent.lock().unwrap();
        if agent.is_object() && agent["paused"] != true {
            *agent = Value::Null;
            drop(agent);
            self.event("agent", Value::Null);
        }
    }

    async fn answer_dialog(self: &Arc<Self>, accept: bool, text: Option<&str>) -> Reply {
        // The engine reports the dialog closed itself, before any dialog the page opens next.
        let dialog = self.dialog.lock().unwrap().clone();
        let kind = dialog["kind"].as_str().ok_or("The page isn't showing a dialog.")?;
        let text = text.or(dialog["defaultText"].as_str()).filter(|_| accept && kind == "prompt");
        // `stay`: the address of the page that keeps its place, as engines already show where it was going.
        let stay = dialog["url"].as_str().filter(|_| !accept && kind == "beforeunload");
        if let Err(error) = self.request("dialog", json!({"accept": accept, "text": text, "stay": stay})).await {
            if *self.dialog.lock().unwrap() == dialog {
                self.event("dialog", Value::Null);
            }
            return Err(error);
        }
        Ok(json!({"answered": kind, "accepted": accept}))
    }

    /// Navigating answers the page's dialog as a browser does: it leaves on a
    /// beforeunload prompt and dismisses anything else. The new navigation
    /// replaces the one the prompt held, so the page may ask once more.
    async fn leave_dialog(self: &Arc<Self>) {
        let kind = self.dialog.lock().unwrap()["kind"].clone();
        if kind.is_string() {
            let leave = kind == "beforeunload";
            // Chromium takes one answer for both; WebKit would first start the navigation the prompt held.
            #[cfg(target_os = "macos")]
            let accept = leave && !webkit_macos::is_enabled();
            #[cfg(not(target_os = "macos"))]
            let accept = leave;
            let _ = self.answer_dialog(accept, None).await;
            *self.leaving.lock().unwrap() = leave.then(Instant::now);
        }
    }

    /// Closes when the page's dialog opens, closes or changes after this call.
    fn dialog_changes(&self) -> async_channel::Receiver<()> {
        let (sender, changes) = async_channel::bounded(1);
        let mut waits = self.dialog_waits.lock().unwrap();
        waits.retain(|wait| !wait.is_closed());
        waits.push(sender);
        changes
    }

    /// The Browser mod owns the device preview and color scheme, so its
    /// controls show what an agent set: the mod applies the change, then answers.
    async fn ask_mod(
        &self,
        method: &str,
        args: serde_json::Map<String, Value>,
        timer: &gpui::BackgroundExecutor,
    ) -> Reply {
        use gpui::FutureExt as _;
        let (id, answer) = self.ask(method, args);
        let answer = answer.recv().with_timeout(Duration::from_secs(10), timer).await;
        self.asks.lock().unwrap().remove(&id);
        match answer {
            Ok(Ok(Ok(_))) => Ok(Value::Null),
            Ok(Ok(Err(error))) => Err(error),
            _ => Err("The Browser didn't answer. Is Kavex's Browser still open?".into()),
        }
    }

    /// The event queue drops its oldest when full, so a request waits in `asks`
    /// and the queue only wakes the mod: a full one is about to anyway.
    fn ask(&self, method: &str, args: serde_json::Map<String, Value>) -> (u64, async_channel::Receiver<Reply>) {
        let id = ASK_SEQUENCE.fetch_add(1, Relaxed);
        let (sender, answer) = async_channel::bounded(1);
        let event = json!({"event":"agentAsk","data":{"id":id,"method":method,"args":args}});
        self.asks.lock().unwrap().insert(id, Ask { event: Some(event), sender });
        let _ = self.events.0.try_send(json!({"event":"agentAsk"}));
        (id, answer)
    }

    async fn next_event(&self) -> Result<Value, async_channel::RecvError> {
        loop {
            let ask = self.asks.lock().unwrap().values_mut().find_map(|ask| ask.event.take());
            if let Some(ask) = ask {
                return Ok(ask);
            }
            let event = self.events.1.recv().await?;
            if event["event"] != "agentAsk" {
                return Ok(event);
            }
        }
    }

    fn answer(&self, reply: &Value) {
        let Some(ask) = reply["id"].as_u64().and_then(|id| self.asks.lock().unwrap().remove(&id)) else {
            return;
        };
        let _ = ask.sender.try_send(match reply["error"].as_str() {
            Some(error) => Err(error.to_owned()),
            None => Ok(Value::Null),
        });
    }

    fn note_device(&self, params: &Value) {
        *self.device.lock().unwrap() = match params["enabled"] == true {
            true => json!({"width": params["width"], "height": params["height"], "device": params["preset"]}),
            false => Value::Null,
        };
    }

    fn scheme_for(&self, url: &str) -> &'static str {
        native_common::scheme_for(&self.schemes.lock().unwrap(), url)
    }

    /// Whether the page lays out at the device preview's size. Scaling rounds to whole points.
    fn fits_device(&self, size: (u64, u64)) -> bool {
        let device = self.device.lock().unwrap();
        let close = |key: &str, got: u64| device[key].as_u64().is_none_or(|asked| got.abs_diff(asked) * 100 <= asked.max(200));
        close("width", size.0) && close("height", size.1)
    }

    /// The page's CSS viewport as the page measured it, its device preset when Device preview
    /// is on, and its color scheme. `requested` names the size the page should have when it
    /// has another, or when it couldn't be measured (`width` and `height` are null then).
    fn view(&self, measured: Option<(u64, u64)>) -> Value {
        let device = self.device.lock().unwrap().clone();
        let mut viewport = json!({
            "width": measured.map(|size| size.0),
            "height": measured.map(|size| size.1),
            "device": device["device"],
        });
        if !measured.is_some_and(|size| self.fits_device(size)) {
            let panel = *self.viewport.lock().unwrap();
            viewport["requested"] = match device.is_object() {
                true => json!({"width": device["width"], "height": device["height"]}),
                false => json!({"width": panel.map(|size| size.width), "height": panel.map(|size| size.height)}),
            };
        }
        let scheme = self.scheme_for(self.state.lock().unwrap()["url"].as_str().unwrap_or_default());
        json!({"viewport": viewport, "colorScheme": scheme})
    }

    async fn request(self: &Arc<Self>, method: &str, mut params: Value) -> Reply {
        if matches!(method, "navigate" | "back" | "forward" | "reload" | "restart") {
            Box::pin(self.leave_dialog()).await;
        }
        // CEF and the helper load pages in their own process, so they get the whole map.
        if matches!(method, "navigate" | "adopt" | "restart" | "appearance") {
            if !params.is_object() {
                params = json!({});
            }
            params["schemes"] = self.schemes.lock().unwrap().clone();
            if method == "appearance" {
                let url = self.state.lock().unwrap()["url"].as_str().unwrap_or_default().to_owned();
                params["scheme"] = json!(self.scheme_for(&url));
            }
        }
        if params["localOnly"] == true
            && !self.shown.load(Relaxed)
            && !(params["_ownerOpen"] == true && self.agent_open.load(Relaxed))
        {
            return Err("the Browser preview is no longer available to this terminal".into());
        }
        #[cfg(target_os = "windows")]
        if webview2::is_enabled() {
            {
                let retired = self.retired.lock().unwrap();
                if *retired {
                    return Err("the browser preview closed".into());
                }
                self.generation.store(u64::MAX, Relaxed);
                if method == "navigate" {
                    self.touched();
                }
            }
            let reply = webview2::request(self.clone(), method, params).await;
            if method == "close" {
                *self.state.lock().unwrap() = Value::Null;
                self.clear_highlight();
                let _ = self.frames.0.force_send(FrameUpdate::Clear);
            }
            return reply;
        }
        #[cfg(target_os = "macos")]
        if webkit_macos::is_enabled() {
            {
                let retired = self.retired.lock().unwrap();
                if *retired {
                    return Err("the browser preview closed".into());
                }
                self.generation.store(u64::MAX, Relaxed);
                if method == "navigate" {
                    self.touched();
                }
            }
            let reply = webkit_macos::request(self.clone(), method, params).await;
            if method == "close" {
                *self.state.lock().unwrap() = Value::Null;
                self.clear_highlight();
                let _ = self.frames.0.force_send(FrameUpdate::Clear);
            }
            return reply;
        }
        #[cfg(target_os = "linux")]
        if cef_linux::is_enabled() {
            {
                let retired = self.retired.lock().unwrap();
                if *retired {
                    return Err("the browser preview closed".into());
                }
                self.generation.store(u64::MAX, Relaxed);
                if method == "navigate" {
                    self.touched();
                }
            }
            let reply = cef_linux::request(self.clone(), method, params).await;
            if method == "close" {
                *self.state.lock().unwrap() = Value::Null;
                self.clear_highlight();
                let _ = self.frames.0.force_send(FrameUpdate::Clear);
            }
            return reply;
        }
        if matches!(method, "zoom" | "find") {
            return Err(format!("{method} isn't available with the legacy browser helper"));
        }
        let (service, recv) = {
            let retired = self.retired.lock().unwrap();
            if *retired {
                return Err("the browser preview closed".into());
            }
            let service = service(true)?.ok_or("browser helper unavailable")?;
            if self.generation.swap(service.generation, Relaxed) != service.generation {
                if let Some(viewport) = *self.viewport.lock().unwrap() {
                    self.send_viewport(&service, viewport);
                }
                if method != "emulation" {
                    let emulation = self.emulation.lock().unwrap().clone();
                    if emulation["enabled"] == true {
                        service.send(&self.key, "emulation", emulation, None)?;
                    }
                }
                service.send_control(
                    &self.key,
                    "visibility",
                    json!({"visible": self.shown.load(Relaxed)}),
                )?;
            }
            if method == "navigate" {
                self.touched();
            }
            if method == "devtoolsOpen" {
                // Pass the known dock viewport and display scale so DevTools
                // opens at the right size and native HiDPI on its first frame
                // without a redundant devtoolsResize round-trip.
                let dock_vp = *self.dock.viewport.lock().unwrap();
                let scale = dock_vp
                    .or_else(|| *self.viewport.lock().unwrap())
                    .map(|vp| vp.scale);
                if dock_vp.is_some() || scale.is_some() {
                    if !params.is_object() {
                        params = json!({});
                    }
                    if let Some(obj) = params.as_object_mut() {
                        if let Some(vp) = dock_vp {
                            obj.entry("width").or_insert_with(|| json!(vp.width));
                            obj.entry("height").or_insert_with(|| json!(vp.height));
                            *self.dock.sent_viewport.lock().unwrap() = Some(vp);
                        }
                        if let Some(scale) = scale {
                            obj.entry("scale").or_insert_with(|| json!(scale));
                        }
                    }
                }
            }
            let (sender, recv) = async_channel::bounded(1);
            service.send(&self.key, method, params, Some(sender))?;
            (service, recv)
        };
        let reply = recv
            .recv()
            .await
            .map_err(|_| "browser helper disconnected".to_owned())?;
        if method == "close" && self.generation.load(Relaxed) == service.generation {
            // The CLI closes the page, not the mod tab. Keep the connection so
            // retirement still closes a page that a queued UI request reopened.
            *self.state.lock().unwrap() = Value::Null;
            self.clear_highlight();
            let _ = self.frames.0.force_send(FrameUpdate::Clear);
        }
        reply
    }

    fn input(&self, method: &str, params: Value) {
        let retired = self.retired.lock().unwrap();
        if *retired || !self.shown.load(Relaxed) {
            return;
        }
        // The helper would reopen a page that closed in between.
        let _open = (!native_engine()).then_some(retired);
        self.fire(method, params);
    }

    /// Sends the page's engine a request nobody waits for.
    fn fire(&self, method: &str, params: Value) {
        #[cfg(test)]
        self.inputs.lock().unwrap().push((method.to_owned(), params.clone()));
        #[cfg(target_os = "windows")]
        if webview2::is_enabled() {
            if let Some(session) = find(&self.key) {
                webview2::fire_request(session, method, params);
            }
            return;
        }
        #[cfg(target_os = "macos")]
        if webkit_macos::is_enabled() {
            if let Some(session) = find(&self.key) {
                webkit_macos::fire_request(session, method, params);
            }
            return;
        }
        #[cfg(target_os = "linux")]
        if cef_linux::is_enabled() {
            if let Some(session) = find(&self.key) {
                cef_linux::fire_request(session, method, params);
            }
            return;
        }
        if let Some(service) = self.connected() {
            let _ = service.send(&self.key, method, params, None);
        }
    }

    fn surface_input(&self, dock: bool, method: &str, params: Value) {
        let method = if dock {
            if !self.dock.open.load(Relaxed) {
                return;
            }
            match method {
                "pointer" => "devtoolsPointer",
                "key" => "devtoolsKey",
                "text" => "devtoolsText",
                "clipboard" => "devtoolsClipboard",
                _ => return,
            }
        } else {
            method
        };
        self.input(method, params);
    }

    async fn surface_clipboard(&self, dock: bool, action: &str, text: Option<String>) -> Option<String> {
        let method = if dock {
            if !self.dock.open.load(Relaxed) {
                return None;
            }
            "devtoolsClipboard"
        } else {
            "clipboard"
        };
        let params = match text {
            Some(text) => json!({ "action": action, "text": text }),
            None => json!({ "action": action }),
        };
        #[cfg(target_os = "windows")]
        if webview2::is_enabled() {
            let retired = self.retired.lock().unwrap();
            if *retired || !self.shown.load(Relaxed) {
                return None;
            }
            drop(retired);
            let session = find(&self.key)?;
            let value = webview2::request(session, method, params).await.ok()?;
            return value["text"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        #[cfg(target_os = "macos")]
        if webkit_macos::is_enabled() {
            let retired = self.retired.lock().unwrap();
            if *retired || !self.shown.load(Relaxed) {
                return None;
            }
            drop(retired);
            let session = find(&self.key)?;
            let value = webkit_macos::request(session, method, params).await.ok()?;
            return value["text"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        #[cfg(target_os = "linux")]
        if cef_linux::is_enabled() {
            let retired = self.retired.lock().unwrap();
            if *retired || !self.shown.load(Relaxed) {
                return None;
            }
            drop(retired);
            let session = find(&self.key)?;
            let value = cef_linux::request(session, method, params).await.ok()?;
            return value["text"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned);
        }
        let (recv, _) = {
            let retired = self.retired.lock().unwrap();
            if *retired || !self.shown.load(Relaxed) {
                return None;
            }
            let service = self.connected()?;
            let (sender, recv) = async_channel::bounded(1);
            service.send(&self.key, method, params, Some(sender)).ok()?;
            (recv, service)
        };
        let value = recv.recv().await.ok()?.ok()?;
        value["text"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    }

    fn sync_visibility(&self, owner: Option<&Owner>, shown: bool, docked: bool) {
        // Hide the old page immediately, before the mod's deferred tab switch.
        // Explicitly hiding the current owner's dock also ends agent access.
        // A standalone Browser tab just went offscreen when switching tabs.
        let here = owner == self.owner.get();
        if docked && here && !shown && self.shown.load(Relaxed) {
            self.agent_open.store(false, Relaxed);
        }
        self.update_visibility(here && shown);
    }

    fn update_visibility(&self, copy_shown: bool) {
        let retired = self.retired.lock().unwrap();
        let shown = !*retired && copy_shown && self.selected.load(Relaxed);
        if self.shown.swap(shown, Relaxed) != shown {
            if !shown {
                self.region.store(false, Relaxed);
                self.clear_highlight();
            }
            #[cfg(target_os = "windows")]
            if webview2::is_enabled() {
                webview2::set_visibility(&self.key, shown);
                return;
            }
            #[cfg(target_os = "macos")]
            if webkit_macos::is_enabled() {
                webkit_macos::set_visibility(&self.key, shown);
                return;
            }
            #[cfg(target_os = "linux")]
            if cef_linux::is_enabled() {
                cef_linux::set_visibility(&self.key, shown);
                return;
            }
            if let Some(service) = self.connected() {
                let _ = service.send_control(&self.key, "visibility", json!({"visible":shown}));
                if shown && self.dock.open.load(Relaxed)
                    && let Some(viewport) = *self.dock.viewport.lock().unwrap()
                {
                    self.send_dock_viewport(&service, viewport);
                }
            }
        }
    }

    fn connected(&self) -> Option<Arc<Service>> {
        service(false)
            .ok()
            .flatten()
            .filter(|service| service.generation == self.generation.load(Relaxed))
    }

    fn resize(&self, viewport: Viewport) {
        let mut current = self.viewport.lock().unwrap();
        if *current == Some(viewport) {
            return;
        }
        *current = Some(viewport);
        if let Some(service) = self.connected() {
            self.send_viewport(&service, viewport);
        }
    }

    fn resize_dock(&self, viewport: Viewport) {
        let mut current = self.dock.viewport.lock().unwrap();
        if *current == Some(viewport) {
            return;
        }
        *current = Some(viewport);
        if self.dock.open.load(Relaxed) && self.shown.load(Relaxed)
            && let Some(service) = self.connected()
        {
            self.send_dock_viewport(&service, viewport);
        }
    }

    fn send_dock_viewport(&self, service: &Service, viewport: Viewport) {
        *self.dock.sent_viewport.lock().unwrap() = Some(viewport);
        let _ = service.send(
            &self.key,
            "devtoolsResize",
            json!({"width":viewport.width,"height":viewport.height,"scale":viewport.scale}),
            None,
        );
    }

    fn send_viewport(&self, service: &Service, viewport: Viewport) {
        let _ = service.send(
            &self.key,
            "resize",
            json!({"width":viewport.width,"height":viewport.height,"scale":viewport.scale}),
            None,
        );
    }

    fn clear_highlight(&self) {
        *self.highlight.lock().unwrap() = surface::Highlight::default();
        let _ = self.frames.0.try_send(FrameUpdate::Redraw);
    }

    fn report_emulation_layout(&self, viewport: Viewport, frame: Rect) {
        let mut current = self.emulation_layout.lock().unwrap();
        if *current != Some((viewport, frame)) {
            *current = Some((viewport, frame));
            self.event("emulation-layout", json!({
                "width":viewport.width,"height":viewport.height,"scale":viewport.scale,
                "frame":{"x":frame.x,"y":frame.y,"width":frame.width,"height":frame.height},
            }));
        }
    }

    fn inspecting(&self) -> bool {
        self.shown.load(Relaxed) && ready_to_inspect(&self.state.lock().unwrap())
    }

    fn event(&self, event: &str, data: Value) {
        // Console and network logs are fetched on demand via RPC. Streaming
        // events are unused by the Browser mod and on noisy pages can evict
        // state/selection events from the bounded event queue.
        if matches!(event, "console" | "network") {
            return;
        }
        if event == "devtools" {
            let open = data["open"] == true;
            self.dock.epoch.fetch_add(1, Relaxed);
            self.dock.open.store(open, Relaxed);
            if open {
                if let Some(viewport) = *self.dock.viewport.lock().unwrap()
                    && *self.dock.sent_viewport.lock().unwrap() != Some(viewport)
                    && let Some(service) = self.connected()
                {
                    self.send_dock_viewport(&service, viewport);
                }
            } else {
                *self.dock.sent_viewport.lock().unwrap() = None;
                let _ = self.dock.frames.0.force_send(FrameUpdate::Clear);
            }
        }
        if event == "dialog" {
            if data["kind"] == "beforeunload"
                && self.leaving.lock().unwrap().take().is_some_and(|at| at.elapsed() < ASKS_AGAIN)
            {
                return self.fire("dialog", json!({"accept": true}));
            }
            {
                let mut dialog = self.dialog.lock().unwrap();
                if *dialog == data {
                    return;
                }
                *dialog = data.clone();
            }
            self.dialog_waits.lock().unwrap().clear();
        }
        if event == "emulation-state" {
            let mut current = self.emulation.lock().unwrap();
            if *current != data {
                if data["enabled"] != true || data["rulers"] != true {
                    *self.ruler_guides.lock().unwrap() = surface::RulerGuides::default();
                }
                if ["enabled", "width", "height"].iter().any(|key| current[*key] != data[*key]) {
                    self.region.store(false, Relaxed);
                    self.highlight.lock().unwrap().apply(&json!({"kind":"leave"}), true);
                    *self.emulation_layout.lock().unwrap() = None;
                }
                *self.emulation_state.lock().unwrap() = EmulationState::from_value(&data);
                *current = data;
                let _ = self.frames.0.try_send(FrameUpdate::Redraw);
            }
            return;
        }
        if event == "state" {
            let mut state = self.state.lock().unwrap();
            if data["url"] != state["url"]
                || data["loading"] == true
                || data["inspecting"] == false
                || data["error"].is_string()
            {
                self.clear_highlight();
            }
            if data["url"] != state["url"] || data["loading"] == true {
                self.region.store(false, Relaxed);
            }
            *state = data.clone();
        }
        if event == "selection" {
            let state = self.state.lock().unwrap();
            let mut highlight = self.highlight.lock().unwrap();
            if !self.shown.load(Relaxed) || (data["url"].is_string() && data["url"] != state["url"])
            {
                return;
            }
            highlight.apply(&data, ready_to_inspect(&state));
            // Hover and leave highlights are painted directly by the native
            // surface; the Browser mod ignores them, so don't wake QuickJS.
            if matches!(data["kind"].as_str(), Some("hover" | "leave")) {
                drop(highlight);
                drop(state);
                let _ = self.frames.0.try_send(FrameUpdate::Redraw);
                return;
            }
        }
        if event == "annotations" {
            // Geometry changes are for the native overlay only. In particular,
            // scrolling many pins must not evict UI actions from the event queue.
            let state = self.state.lock().unwrap();
            let mut highlight = self.highlight.lock().unwrap();
            if self.shown.load(Relaxed)
                && ready_to_inspect(&state)
                && data["url"].is_string()
                && data["url"] == state["url"]
            {
                highlight.update_annotations(&data);
                let _ = self.frames.0.try_send(FrameUpdate::Redraw);
            }
            return;
        }
        if event == "annotation-open" && !self.inspecting() {
            return;
        }
        let _ = self.events.0.force_send(json!({"event":event,"data":data}));
        // There may be no new pixels on an inspector-only event.
        if matches!(event, "state" | "selection") {
            // A zero-payload event wakes the view without replacing a newer frame.
            let _ = self.frames.0.try_send(FrameUpdate::Redraw);
        }
    }
}

fn ready_to_inspect(state: &Value) -> bool {
    state["inspecting"] == true && state["loading"] != true && state["error"].is_null()
}

struct QueuedWrite {
    id: u64,
    session: String,
    method: String,
    params: Value,
    has_sender: bool,
}

struct WriteState {
    queue: VecDeque<QueuedWrite>,
    closed: bool,
}

struct WriteQueue {
    state: Mutex<WriteState>,
    ready: Condvar,
}

impl WriteQueue {
    fn new() -> Self {
        Self {
            state: Mutex::new(WriteState {
                queue: VecDeque::new(),
                closed: false,
            }),
            ready: Condvar::new(),
        }
    }

    fn push(&self, item: QueuedWrite, bound: Option<usize>) -> Result<(), String> {
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return Err("browser helper disconnected".into());
        }
        if !item.has_sender
            && let Some(back) = state.queue.back_mut()
            && try_coalesce_write(back, &item)
        {
            return Ok(());
        }
        if bound.is_some_and(|limit| state.queue.len() >= limit) {
            return Err("browser helper is busy".into());
        }
        state.queue.push_back(item);
        self.ready.notify_one();
        Ok(())
    }

    fn drain_batch(&self, out: &mut Vec<QueuedWrite>) -> bool {
        let mut state = self.state.lock().unwrap();
        while state.queue.is_empty() && !state.closed {
            state = self.ready.wait(state).unwrap();
        }
        if state.queue.is_empty() {
            return false;
        }
        out.extend(state.queue.drain(..));
        true
    }

    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.queue.clear();
        self.ready.notify_all();
    }
}

fn try_coalesce_write(back: &mut QueuedWrite, next: &QueuedWrite) -> bool {
    if back.has_sender || next.has_sender || back.session != next.session || back.method != next.method {
        return false;
    }
    match back.method.as_str() {
        "pointer" | "devtoolsPointer" => {
            let kind = back.params["kind"].as_str();
            if kind != next.params["kind"].as_str() {
                return false;
            }
            if kind == Some("move")
                && back.params["button"] == next.params["button"]
                && back.params["modifiers"] == next.params["modifiers"]
                && back.params["viewport"] == next.params["viewport"]
            {
                back.params = next.params.clone();
                return true;
            }
            if kind == Some("wheel")
                && back.params["modifiers"] == next.params["modifiers"]
                && back.params["viewport"] == next.params["viewport"]
                && let (Some(dx0), Some(dy0), Some(dx1), Some(dy1)) = (
                    back.params["deltaX"].as_f64(),
                    back.params["deltaY"].as_f64(),
                    next.params["deltaX"].as_f64(),
                    next.params["deltaY"].as_f64(),
                )
            {
                let dx = dx0 + dx1;
                let dy = dy0 + dy1;
                if dx.is_finite() && dy.is_finite() {
                    back.params["x"] = next.params["x"].clone();
                    back.params["y"] = next.params["y"].clone();
                    back.params["deltaX"] = json!(dx);
                    back.params["deltaY"] = json!(dy);
                    return true;
                }
            }
            false
        }
        "resize" | "devtoolsResize" => {
            back.params = next.params.clone();
            true
        }
        _ => false,
    }
}

const FRAME_POOL_MAX_BYTES: usize = 8 * 1024 * 1024;
const FRAME_POOL_MAX_SLOTS: usize = 6;

enum PendingPayload {
    Json(Vec<u8>),
    Binary { header_len: usize, raw: Vec<u8> },
}

impl PendingPayload {
    fn into_buf(self) -> Vec<u8> {
        match self {
            Self::Json(raw) | Self::Binary { raw, .. } => raw,
        }
    }
}

struct PendingFrame {
    session: Arc<Session>,
    dock: bool,
    dock_epoch: u64,
    payload: PendingPayload,
}

struct FrameDecodeState {
    slots: HashMap<(String, bool), PendingFrame>,
    order: VecDeque<(String, bool)>,
    pool: Vec<Vec<u8>>,
    closed: bool,
}

struct FrameDecoder {
    state: Mutex<FrameDecodeState>,
    ready: Condvar,
}

impl FrameDecoder {
    fn start() -> Arc<Self> {
        let decoder = Arc::new(Self {
            state: Mutex::new(FrameDecodeState {
                slots: HashMap::new(),
                order: VecDeque::new(),
                pool: Vec::new(),
                closed: false,
            }),
            ready: Condvar::new(),
        });
        // Two worker threads let the page and DevTools dock decode in parallel.
        for _ in 0..2 {
            let worker = decoder.clone();
            std::thread::spawn(move || {
                let mut b64_buf = Vec::new();
                let mut scratch = Vec::new();
                while let Some(pending) = worker.take_next() {
                    let current = |p: &PendingFrame| {
                        p.session.shown.load(Relaxed)
                            && (!p.dock
                                || (p.session.dock.open.load(Relaxed)
                                    && p.session.dock.epoch.load(Relaxed) == p.dock_epoch))
                    };
                    let decoded = if current(&pending) {
                        match &pending.payload {
                            PendingPayload::Json(raw) => {
                                decode_frame_json(raw, &mut b64_buf, &mut scratch)
                            }
                            PendingPayload::Binary { header_len, raw } => {
                                decode_frame_binary(
                                    &raw[..*header_len],
                                    &raw[*header_len..],
                                    &mut scratch,
                                )
                            }
                        }
                    } else {
                        None
                    };
                    if let Some(decoded) = decoded
                        && current(&pending)
                    {
                        if pending.dock {
                            let _ = pending
                                .session
                                .dock
                                .frames
                                .0
                                .force_send(FrameUpdate::Image(decoded));
                        } else {
                            let _ = pending
                                .session
                                .frames
                                .0
                                .force_send(FrameUpdate::Image(decoded));
                        }
                    }
                    worker.recycle(pending.payload.into_buf());
                }
            });
        }
        decoder
    }

    fn take_buffer(&self) -> Vec<u8> {
        self.state
            .lock()
            .unwrap()
            .pool
            .pop()
            .unwrap_or_default()
    }

    fn recycle(&self, mut buf: Vec<u8>) {
        if buf.capacity() == 0 || buf.capacity() > FRAME_POOL_MAX_BYTES {
            return;
        }
        buf.clear();
        let mut state = self.state.lock().unwrap();
        if !state.closed && state.pool.len() < FRAME_POOL_MAX_SLOTS {
            state.pool.push(buf);
        }
    }

    fn push(&self, session: Arc<Session>, dock: bool, payload: PendingPayload) {
        let dock_epoch = session.dock.epoch.load(Relaxed);
        let mut state = self.state.lock().unwrap();
        if state.closed {
            return;
        }
        let key = (session.key.clone(), dock);
        let replaced = state.slots.insert(
            key.clone(),
            PendingFrame {
                session,
                dock,
                dock_epoch,
                payload,
            },
        );
        if let Some(old) = replaced {
            let mut buf = old.payload.into_buf();
            if buf.capacity() <= FRAME_POOL_MAX_BYTES && state.pool.len() < FRAME_POOL_MAX_SLOTS {
                buf.clear();
                state.pool.push(buf);
            }
        } else {
            state.order.push_back(key);
            self.ready.notify_one();
        }
    }

    fn take_next(&self) -> Option<PendingFrame> {
        let mut state = self.state.lock().unwrap();
        loop {
            if let Some(key) = state.order.pop_front()
                && let Some(frame) = state.slots.remove(&key)
            {
                return Some(frame);
            }
            if state.closed {
                return None;
            }
            state = self.ready.wait(state).unwrap();
        }
    }

    fn close(&self) {
        let mut state = self.state.lock().unwrap();
        state.closed = true;
        state.slots.clear();
        state.order.clear();
        state.pool.clear();
        self.ready.notify_all();
    }
}

fn extract_frame_header(bytes: &[u8]) -> Option<(bool, &str)> {
    let (dock, rest) = if let Some(rest) = bytes.strip_prefix(br#"{"event":"frame","session":""#) {
        (false, rest)
    } else if let Some(rest) = bytes.strip_prefix(br#"{"event":"devtoolsFrame","session":""#) {
        (true, rest)
    } else {
        return None;
    };
    let head = &rest[..rest.len().min(200)];
    let end = head.iter().position(|&b| b == b'"')?;
    let key = &head[..end];
    if key.is_empty() || key.contains(&b'\\') {
        return None;
    }
    Some((dock, std::str::from_utf8(key).ok()?))
}

struct Service {
    generation: u64,
    child: Mutex<Child>,
    write: Arc<WriteQueue>,
    decoder: Arc<FrameDecoder>,
    pending: Mutex<HashMap<u64, Sender>>,
    next: AtomicU64,
    alive: AtomicBool,
}

fn service(start: bool) -> Result<Option<Arc<Service>>, String> {
    let mut current = SERVICE.lock().unwrap();
    if let Some(service) = current.as_ref().filter(|s| s.alive.load(Relaxed)) {
        return Ok(Some(service.clone()));
    }
    if !start {
        return Ok(None);
    }
    let service = Service::start()?;
    *current = Some(service.clone());
    Ok(Some(service))
}

impl Service {
    fn start() -> Result<Arc<Self>, String> {
        let mut cmd = helper_command()?;
        cmd.stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("cannot start Browser helper: {e}"))?;
        let out = child.stdout.take().ok_or("Browser helper has no stdout")?;
        let input = child.stdin.take().ok_or("Browser helper has no stdin")?;
        // Coalesce bursty pointer/wheel/resize traffic while keeping visibility
        // transitions and close unbounded. All messages still go out in order.
        let write = Arc::new(WriteQueue::new());
        let decoder = FrameDecoder::start();
        let service = Arc::new(Self {
            generation: SERVICE_SEQUENCE.fetch_add(1, Relaxed),
            child: Mutex::new(child),
            write: write.clone(),
            decoder,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            alive: AtomicBool::new(true),
        });
        let receiver = service.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::with_capacity(512 * 1024, out);
            let mut bytes = Vec::new();
            loop {
                let first = match reader.fill_buf() {
                    Ok(&[]) | Err(_) => break,
                    Ok(buf) => buf[0],
                };
                if first == 0x01 {
                    reader.consume(1);
                    let mut lens = [0u8; 8];
                    if reader.read_exact(&mut lens).is_err() {
                        break;
                    }
                    let hdr_len = u32::from_le_bytes([lens[0], lens[1], lens[2], lens[3]]) as usize;
                    let body_len = u32::from_le_bytes([lens[4], lens[5], lens[6], lens[7]]) as usize;
                    let total = hdr_len.saturating_add(body_len);
                    if hdr_len == 0 || hdr_len > 64 * 1024 || total as u64 > MAX_LINE {
                        break;
                    }
                    bytes.clear();
                    bytes.resize(total, 0);
                    if reader.read_exact(&mut bytes).is_err() {
                        break;
                    }
                    if let Some((dock, key)) = extract_frame_header(&bytes[..hdr_len])
                        && let Some(session) =
                            find(key).filter(|s| s.generation.load(Relaxed) == receiver.generation)
                        && session.shown.load(Relaxed)
                        && (!dock || session.dock.open.load(Relaxed))
                    {
                        let raw = std::mem::replace(&mut bytes, receiver.decoder.take_buffer());
                        receiver
                            .decoder
                            .push(session, dock, PendingPayload::Binary { header_len: hdr_len, raw });
                    }
                    continue;
                }
                bytes.clear();
                let Ok(size) = (&mut reader)
                    .take(MAX_LINE + 1)
                    .read_until(b'\n', &mut bytes)
                else {
                    break;
                };
                if size == 0 || size as u64 > MAX_LINE {
                    break;
                }
                // Offload PNG frame decoding so large frames never head-of-line
                // block input replies, hover picks, or the other surface.
                if let Some((dock, key)) = extract_frame_header(&bytes) {
                    if let Some(session) =
                        find(key).filter(|s| s.generation.load(Relaxed) == receiver.generation)
                        && session.shown.load(Relaxed)
                        && (!dock || session.dock.open.load(Relaxed))
                    {
                        let raw = std::mem::replace(&mut bytes, receiver.decoder.take_buffer());
                        receiver
                            .decoder
                            .push(session, dock, PendingPayload::Json(raw));
                    }
                    continue;
                }
                if let Ok(message) = serde_json::from_slice::<Value>(&bytes) {
                    receiver.receive(message);
                }
            }
            receiver.disconnect();
        });
        let writer = service.clone();
        std::thread::spawn(move || {
            let mut input = BufWriter::new(input);
            let mut batch = Vec::new();
            while write.drain_batch(&mut batch) {
                let mut failed = false;
                for item in batch.drain(..) {
                    let wire = json!({
                        "id": item.id,
                        "session": item.session,
                        "method": item.method,
                        "params": item.params,
                    });
                    if serde_json::to_writer(&mut input, &wire).is_err()
                        || input.write_all(b"\n").is_err()
                    {
                        failed = true;
                        break;
                    }
                }
                if failed || input.flush().is_err() {
                    break;
                }
            }
            drop(input);
            writer.disconnect();
        });
        Ok(service)
    }

    fn send(
        &self,
        session: &str,
        method: &str,
        params: Value,
        sender: Option<Sender>,
    ) -> Result<(), String> {
        self.enqueue(session, method, params, sender, Some(128))
    }

    fn send_control(&self, session: &str, method: &str, params: Value) -> Result<(), String> {
        self.enqueue(session, method, params, None, None)
    }

    fn enqueue(
        &self,
        session: &str,
        method: &str,
        params: Value,
        sender: Option<Sender>,
        bound: Option<usize>,
    ) -> Result<(), String> {
        if !self.alive.load(Relaxed) {
            return Err("browser helper disconnected".into());
        }
        let id = self.next.fetch_add(1, Relaxed);
        let has_sender = sender.is_some();
        if let Some(sender) = sender {
            self.pending.lock().unwrap().insert(id, sender);
        }
        let params = if params.is_object() {
            params
        } else {
            json!({})
        };
        let queued = QueuedWrite {
            id,
            session: session.to_owned(),
            method: method.to_owned(),
            params,
            has_sender,
        };
        if let Err(err) = self.write.push(queued, bound) {
            if has_sender {
                self.pending.lock().unwrap().remove(&id);
            }
            return Err(err);
        }
        Ok(())
    }

    fn receive(&self, mut message: Value) {
        if let Some(id) = message["id"].as_u64() {
            if let Some(sender) = self.pending.lock().unwrap().remove(&id) {
                let result = if message["ok"] == true {
                    Ok(message["result"].take())
                } else {
                    Err(message["error"]
                        .as_str()
                        .unwrap_or("browser operation failed")
                        .to_owned())
                };
                let _ = sender.try_send(result);
            }
            return;
        }
        let Some(key) = message["session"].as_str() else {
            return;
        };
        if message["event"] == "download" {
            return self.download(key, &message["data"]);
        }
        let Some(session) = find(key).filter(|s| s.generation.load(Relaxed) == self.generation)
        else {
            return;
        };
        let data = message["data"].take();
        let event = message["event"].as_str().unwrap_or_default();
        if event == "devtoolsFrame" {
            if session.shown.load(Relaxed) && session.dock.open.load(Relaxed)
                && let Some(frame) = frame(&data)
            {
                let _ = session.dock.frames.0.force_send(FrameUpdate::Image(frame));
            }
        } else if event == "frame" {
            if session.shown.load(Relaxed)
                && let Some(frame) = frame(&data)
            {
                let _ = session.frames.0.force_send(FrameUpdate::Image(frame));
            }
        } else if !event.is_empty() {
            session.event(event, data);
        }
    }

    /// The helper saves a download where Kavex says, which outlives its tab.
    fn download(&self, key: &str, data: &Value) {
        let native = format!("helper:{}:{}", self.generation, data["key"].as_str().unwrap_or_default());
        match data["phase"].as_str() {
            Some("start") => {
                let url = data["url"].as_str().unwrap_or_default();
                let path = downloads::target(data["name"].as_str().unwrap_or_default(), url);
                if let Some(path) = &path {
                    downloads::begin(find(key).as_deref(), native, path.clone(), url, None);
                }
                let _ = self.send(key, "saveDownload", json!({"key": data["key"], "path": path.as_deref().map(Path::to_string_lossy)}), None);
            }
            Some("done") => downloads::finish(&native, Ok(())),
            Some("failed") => downloads::finish(&native, Err(data["error"].as_str().unwrap_or("Download failed").to_owned())),
            _ => {}
        }
    }

    fn disconnect(&self) {
        if !self.alive.swap(false, Relaxed) {
            return;
        }
        self.write.close();
        self.decoder.close();
        for (_, sender) in self.pending.lock().unwrap().drain() {
            let _ = sender.try_send(Err("browser helper disconnected".into()));
        }
        for session in all_sessions().into_iter().filter(|s| {
            s.generation
                .compare_exchange(self.generation, 0, Relaxed, Relaxed)
                .is_ok()
        }) {
            if session.dock.open.load(Relaxed) {
                session.event("devtools", json!({"open":false}));
            }
            session.event("dialog", Value::Null);
            let mut state = session.state.lock().unwrap().clone();
            if !state.is_object() {
                state = json!({});
            }
            state["error"] = json!("Browser helper disconnected. Reload to restart it.");
            state["loading"] = json!(false);
            state["inspecting"] = json!(false);
            session.event("state", state);
        }
    }
}

#[derive(Deserialize)]
struct FrameViewport {
    width: u64,
    height: u64,
}

#[derive(Deserialize)]
struct FramePayload<'a> {
    width: u64,
    height: u64,
    #[serde(default)]
    emulated: bool,
    viewport: Option<FrameViewport>,
    #[serde(borrow)]
    png: Cow<'a, str>,
    #[serde(rename = "visualScale")]
    visual_scale: Option<f64>,
}

#[derive(Deserialize)]
struct FrameMessage<'a> {
    #[serde(borrow)]
    data: FramePayload<'a>,
}

#[derive(Deserialize)]
struct BinaryFrameHeader<'a> {
    width: u64,
    height: u64,
    #[serde(default)]
    emulated: bool,
    viewport: Option<FrameViewport>,
    #[serde(rename = "visualScale")]
    visual_scale: Option<f64>,
    #[serde(default, borrow)]
    format: Option<Cow<'a, str>>,
}

fn decode_frame_binary(header: &[u8], body: &[u8], scratch: &mut Vec<u8>) -> Option<Frame> {
    let parsed: BinaryFrameHeader<'_> = serde_json::from_slice(header).ok()?;
    let viewport = parsed.viewport.map(|vp| (vp.width, vp.height));
    let is_jpeg = parsed.format.as_deref() == Some("jpeg");
    build_frame_bytes(
        parsed.width,
        parsed.height,
        parsed.emulated,
        viewport,
        body,
        is_jpeg,
        parsed.visual_scale,
        scratch,
    )
}

fn decode_frame_json(raw: &[u8], b64_buf: &mut Vec<u8>, scratch: &mut Vec<u8>) -> Option<Frame> {
    let parsed: FrameMessage<'_> = serde_json::from_slice(raw).ok()?;
    let data = parsed.data;
    let viewport = data.viewport.map(|vp| (vp.width, vp.height));
    build_frame(
        data.width,
        data.height,
        data.emulated,
        viewport,
        &data.png,
        data.visual_scale,
        b64_buf,
        scratch,
    )
}

fn frame(data: &Value) -> Option<Frame> {
    let width = data["width"].as_u64()?;
    let height = data["height"].as_u64()?;
    let emulated = data["emulated"] == true;
    let viewport = if let Some(vp) = data.get("viewport") {
        Some((vp["width"].as_u64()?, vp["height"].as_u64()?))
    } else {
        None
    };
    let png = data["png"].as_str()?;
    let visual_scale = data["visualScale"].as_f64();
    let mut b64_buf = Vec::new();
    let mut scratch = Vec::new();
    build_frame(
        width,
        height,
        emulated,
        viewport,
        png,
        visual_scale,
        &mut b64_buf,
        &mut scratch,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_frame(
    width: u64,
    height: u64,
    emulated: bool,
    viewport: Option<(u64, u64)>,
    png_base64: &str,
    visual_scale: Option<f64>,
    b64_buf: &mut Vec<u8>,
    scratch: &mut Vec<u8>,
) -> Option<Frame> {
    b64_buf.clear();
    base64::engine::general_purpose::STANDARD
        .decode_vec(png_base64, b64_buf)
        .ok()?;
    build_frame_bytes(
        width,
        height,
        emulated,
        viewport,
        b64_buf,
        false,
        visual_scale,
        scratch,
    )
}

#[allow(clippy::too_many_arguments)]
fn build_frame_bytes(
    width: u64,
    height: u64,
    emulated: bool,
    viewport: Option<(u64, u64)>,
    image_bytes: &[u8],
    is_jpeg: bool,
    visual_scale: Option<f64>,
    scratch: &mut Vec<u8>,
) -> Option<Frame> {
    let width = u32::try_from(width).ok()?;
    let height = u32::try_from(height).ok()?;
    if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
        return None;
    }
    let css_size = if let Some((w, h)) = viewport {
        let w = u32::try_from(w).ok()?;
        let h = u32::try_from(h).ok()?;
        let (max_width, max_height) = if emulated {
            (MAX_SIDE, MAX_SIDE)
        } else {
            (MAX_CSS_WIDTH, MAX_CSS_HEIGHT)
        };
        if !(1..=max_width).contains(&w) || !(1..=max_height).contains(&h) {
            return None;
        }
        (w, h)
    } else {
        // Older helpers sent CSS-sized images with no separate viewport.
        (width, height)
    };
    let bgra = if is_jpeg {
        decode_jpeg_to_bgra(image_bytes, width, height)?
    } else {
        decode_png_to_bgra(image_bytes, width, height, scratch)?
    };
    Some(Frame {
        image: Arc::new(gpui::RenderImage::new(smallvec::smallvec![
            image::Frame::new(bgra),
        ])),
        css_size,
        emulated,
        visual_scale: visual_scale
            .filter(|scale| (0.01..=100.).contains(scale))
            .map_or(1., |scale| scale as f32),
    })
}

fn decode_jpeg_to_bgra(jpeg_bytes: &[u8], width: u32, height: u32) -> Option<image::RgbaImage> {
    let img = image::load_from_memory_with_format(jpeg_bytes, image::ImageFormat::Jpeg).ok()?;
    if img.width() != width || img.height() != height {
        return None;
    }
    let mut rgba = img.into_rgba8();
    for px in rgba.as_mut().chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    Some(rgba)
}

fn decode_png_to_bgra(
    png_bytes: &[u8],
    width: u32,
    height: u32,
    scratch: &mut Vec<u8>,
) -> Option<image::RgbaImage> {
    let max_alloc =
        usize::try_from(u64::from(width) * u64::from(height) * 8 + 4 * 1024 * 1024).ok()?;
    let mut decoder = png::Decoder::new_with_limits(
        std::io::Cursor::new(png_bytes),
        png::Limits { bytes: max_alloc },
    );
    decoder.set_transformations(png::Transformations::EXPAND | png::Transformations::STRIP_16);
    let mut reader = decoder.read_info().ok()?;
    let header = reader.info();
    if header.width != width || header.height != height {
        return None;
    }
    let (color_type, bit_depth) = reader.output_color_type();
    if bit_depth != png::BitDepth::Eight {
        return None;
    }
    let pixel_count = usize::try_from(u64::from(width) * u64::from(height)).ok()?;
    let out_bytes = pixel_count.checked_mul(4)?;
    let frame_len = reader.output_buffer_size();
    let bgra = match color_type {
        png::ColorType::Rgba => {
            if frame_len != out_bytes {
                return None;
            }
            let mut buf = vec![0u8; out_bytes];
            let info = reader.next_frame(&mut buf).ok()?;
            if info.width != width || info.height != height || info.buffer_size() != out_bytes {
                return None;
            }
            for px in buf.chunks_exact_mut(4) {
                px.swap(0, 2);
            }
            buf
        }
        png::ColorType::Rgb => {
            let expected = pixel_count.checked_mul(3)?;
            if frame_len != expected {
                return None;
            }
            scratch.resize(expected, 0);
            let info = reader.next_frame(scratch).ok()?;
            if info.width != width || info.height != height || info.buffer_size() != expected {
                return None;
            }
            let mut buf = vec![0u8; out_bytes];
            for (dst, rgb) in buf
                .chunks_exact_mut(4)
                .zip(scratch[..expected].chunks_exact(3))
            {
                dst[0] = rgb[2];
                dst[1] = rgb[1];
                dst[2] = rgb[0];
                dst[3] = 255;
            }
            buf
        }
        png::ColorType::Grayscale => {
            if frame_len != pixel_count {
                return None;
            }
            scratch.resize(pixel_count, 0);
            let info = reader.next_frame(scratch).ok()?;
            if info.width != width || info.height != height || info.buffer_size() != pixel_count {
                return None;
            }
            let mut buf = vec![0u8; out_bytes];
            for (dst, &g) in buf.chunks_exact_mut(4).zip(&scratch[..pixel_count]) {
                dst[0] = g;
                dst[1] = g;
                dst[2] = g;
                dst[3] = 255;
            }
            buf
        }
        png::ColorType::GrayscaleAlpha => {
            if frame_len != pixel_count.checked_mul(2)? {
                return None;
            }
            let expected = pixel_count * 2;
            scratch.resize(expected, 0);
            let info = reader.next_frame(scratch).ok()?;
            if info.width != width || info.height != height || info.buffer_size() != expected {
                return None;
            }
            let mut buf = vec![0u8; out_bytes];
            for (dst, ga) in buf
                .chunks_exact_mut(4)
                .zip(scratch[..expected].chunks_exact(2))
            {
                dst[0] = ga[0];
                dst[1] = ga[0];
                dst[2] = ga[0];
                dst[3] = ga[1];
            }
            buf
        }
        png::ColorType::Indexed => return None,
    };
    image::RgbaImage::from_raw(width, height, bgra)
}

fn native_unavailable_error() -> Option<String> {
    #[cfg(target_os = "windows")]
    {
        return webview2::unavailable_reason();
    }
    #[cfg(target_os = "macos")]
    {
        return webkit_macos::unavailable_reason();
    }
    #[cfg(target_os = "linux")]
    {
        return cef_linux::unavailable_reason();
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    None
}

fn helper_command() -> Result<Command, String> {
    let executable = std::env::current_exe().ok();
    let helper = std::env::var_os("KAVEX_BROWSER_HELPER")
        .map(PathBuf::from)
        .or_else(|| {
            let parent = executable.as_ref()?.parent()?;
            let candidates = [
                parent.join("browser-helper/main.mjs"),
                parent.join("../Resources/browser-helper/main.mjs"),
                parent.join("../../browser-helper/main.mjs"),
            ];
            candidates.into_iter().find(|p| p.is_file())
        })
        .ok_or_else(|| {
            native_unavailable_error().unwrap_or_else(|| {
                "Browser helper is not installed. See the Kavex Browser setup guide.".to_owned()
            })
        })?;
    let dir = helper.parent().unwrap_or(Path::new(".")).to_owned();
    let node_name = if cfg!(windows) { "node.exe" } else { "node" };
    let packaged = dir.join(node_name);
    let node = std::env::var_os("KAVEX_BROWSER_NODE")
        .map(PathBuf::from)
        .or_else(|| {
            if packaged.is_file() {
                return Some(packaged);
            }
            std::env::split_paths(&std::env::var_os("PATH")?)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(node_name))
                .find(|p| p.is_file())
        })
        .ok_or("Browser needs Node.js 20 or later. See the Kavex Browser setup guide.")?;
    if !dir
        .join("node_modules/playwright-core/package.json")
        .is_file()
    {
        return Err(
            "Browser dependencies are not installed. See the Kavex Browser setup guide.".into(),
        );
    }
    let profile =
        std::path::absolute(crate::mods::app_dir().join("browser")).map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&profile).map_err(|e| format!("cannot create Browser profile: {e}"))?;
    let mut command = crate::spawn::command(node);
    let scale = f32::from_bits(DISPLAY_SCALE_BITS.load(Relaxed)).clamp(0.5, 4.0);
    command
        .arg(helper)
        .arg("--profile")
        .arg(profile)
        .env("KAVEX_BINARY_FRAMES", "1")
        .env("KAVEX_DISPLAY_SCALE", format!("{scale}"));
    if let Some(chromium) = std::env::var_os("KAVEX_BROWSER_CHROMIUM") {
        command.arg("--chromium").arg(chromium);
    } else if dir.join("browsers").is_dir() {
        command.env("PLAYWRIGHT_BROWSERS_PATH", dir.join("browsers"));
    }
    Ok(command)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn devtools_lifecycle_stays_with_the_preview_and_out_of_the_agent_api() {
        for method in DEVTOOLS_MOD_METHODS.iter().chain(&["zoom", "find"]) {
            assert!(validate_method(method).is_err());
        }
        assert!(session_key(7, "test:devtools").is_err());
        let session = get(78004, "dock-lifecycle").unwrap();
        session.event("devtools", json!({"open":true}));
        assert!(session.dock.open.load(Relaxed));
        session.event("devtools", json!({"open":false}));
        assert!(!session.dock.open.load(Relaxed));
        assert!(matches!(
            session.dock.frames.1.try_recv(),
            Ok(FrameUpdate::Clear)
        ));
        assert!(session.frames.1.try_recv().is_err());
        session.event("devtools", json!({"open":true}));
        assert!(session.dock.open.load(Relaxed));
        release(&session);
        assert!(!session.dock.open.load(Relaxed));
        assert!(session.dock.frames.0.is_closed());
    }

    #[test]
    fn agent_resize_and_appearance_are_answered_by_the_mod_and_state_reports_what_it_applied() {
        assert!(validate_agent_method("resize").is_ok() && validate_agent_method("appearance").is_ok());
        let session = get(78005, "view").unwrap();
        *session.viewport.lock().unwrap() = Some(Viewport { width: 680, height: 500, scale: 2.0 });
        // A page zoomed to 125% has fewer CSS pixels than its panel; one that can't be measured has none.
        assert_eq!(session.view(Some((544, 400))), json!({"viewport": {"width": 544, "height": 400, "device": null}, "colorScheme": "system"}));
        assert_eq!(session.view(None)["viewport"], json!({"width": null, "height": null, "device": null, "requested": {"width": 680, "height": 500}}));
        session.note_device(&json!({"enabled": true, "width": 402, "height": 874, "preset": "iphone-17", "dpr": 3}));
        *session.schemes.lock().unwrap() = json!({"localhost:3000": "dark", "example.com": "light"});
        *session.state.lock().unwrap() = json!({"url": "http://localhost:3000/app"});
        assert_eq!(
            session.view(Some((402, 873))),
            json!({"viewport": {"width": 402, "height": 873, "device": "iphone-17"}, "colorScheme": "dark"})
        );
        assert_eq!(session.view(Some((980, 2130)))["viewport"]["requested"], json!({"width": 402, "height": 874}));
        for (url, scheme) in [
            ("https://me@Example.com:443/a?b", "light"),
            ("http://example.com:8080/", "system"),
            ("http://localhost:3001/?to=http://localhost:3000/", "system"),
            ("about:blank", "system"),
        ] {
            assert_eq!(session.scheme_for(url), scheme, "{url}");
        }
        session.note_device(&json!({"enabled": false}));
        assert!(session.fits_device((1, 1)));

        let next = || {
            let mut context = std::task::Context::from_waker(std::task::Waker::noop());
            match std::future::Future::poll(std::pin::pin!(session.next_event()), &mut context) {
                std::task::Poll::Ready(event) => Some(event.unwrap()),
                std::task::Poll::Pending => None,
            }
        };
        let (first, answer) = session.ask("resize", Default::default());
        let (second, _) = session.ask("appearance", Default::default());
        let (gone, _) = session.ask("resize", Default::default());
        session.asks.lock().unwrap().remove(&gone);
        for title in 0..100 {
            session.event("state", json!({"title": title}));
        }
        assert_eq!(next().unwrap()["data"], json!({"id": first, "method": "resize", "args": {}}));
        assert_eq!(next().unwrap()["data"]["id"], second);
        let rest: Vec<_> = std::iter::from_fn(next).collect();
        assert!(rest.len() == 64 && rest.iter().all(|event| event["event"] == "state"));
        session.answer(&json!({"id": first, "error": "Unknown size"}));
        session.answer(&json!({"id": first}));
        session.answer(&json!({"id": second}));
        assert_eq!(answer.try_recv().unwrap(), Err("Unknown size".to_owned()));
        assert!(session.asks.lock().unwrap().is_empty());
        release(&session);
    }

    #[test]
    fn agent_only_navigates_to_local_address_without_ambiguous_host() {
        for url in [
            "http://localhost:5173/x",
            "https://127.0.0.1/",
            "http://[::1]:8000/",
        ] {
            assert!(local_address(url), "{url}");
        }
        for url in [
            "file://localhost/",
            "http://localhost.example/",
            "http://localhost@remote/",
            "http://remote@localhost/",
            "http://localhost\\@remote/",
            "https://[::1]evil/",
        ] {
            assert!(!local_address(url), "{url}");
        }
    }

    #[test]
    fn invalid_or_oversized_frames_are_not_decoded() {
        assert!(frame(&json!({"width":4097,"height":10,"png":""})).is_none());
        assert!(frame(&json!({"width":10,"height":10,"png":"not a png"})).is_none());
    }

    #[test]
    fn dense_frame_decodes_pixels_and_retains_the_independent_css_viewport() {
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, 401, 251);
        encoder.set_color(png::ColorType::Rgba);
        encoder
            .write_header()
            .unwrap()
            .write_image_data(&vec![0; 401 * 251 * 4])
            .unwrap();
        let mut data = json!({"width":401,"height":251,"png":base64::engine::general_purpose::STANDARD.encode(png)});
        assert_eq!(frame(&data).unwrap().css_size, (401, 251));
        data["viewport"] = json!({"width":321,"height":201});
        let decoded = frame(&data).unwrap();
        assert_eq!(decoded.css_size, (321, 201));
        assert_eq!(
            (
                decoded.image.size(0).width.0,
                decoded.image.size(0).height.0
            ),
            (401, 251)
        );
        data["viewport"]["width"] = json!(1601);
        assert!(frame(&data).is_none());
        data["emulated"] = json!(true);
        data["viewport"] = json!({"width":1920,"height":1080});
        data["visualScale"] = json!(0.5);
        let device = frame(&data).unwrap();
        assert!(device.emulated);
        assert_eq!(device.css_size, (1920, 1080));
        assert_eq!(device.visual_scale, 0.5);
    }

    #[test]
    fn agent_defaults_to_the_latest_eligible_local_preview() {
        let older = get(0, "test-local-preview").unwrap();
        let latest = get(0, "test-remote-preview").unwrap();
        for (session, url, order) in [
            (&older, "http://localhost:3000/", 1),
            (&latest, "https://example.test/", 2),
        ] {
            session.shown.store(true, Relaxed);
            session.generation.store(1, Relaxed);
            session.recent.store(order, Relaxed);
            *session.state.lock().unwrap() = json!({"url":url});
        }
        let sessions = [older.clone(), latest.clone()];
        assert_eq!(
            agent_target(&sessions, None, None).map(|s| s.key.as_str()),
            Some(older.key.as_str())
        );
        assert!(agent_target(&sessions, Some(&latest.key), None).is_none());
    }

    #[test]
    fn write_queue_coalesces_pointer_moves_wheels_and_resizes_without_merging_awaited_or_clicks() {
        let q = WriteQueue::new();
        let make = |id, session: &str, method: &str, params: Value, has_sender| QueuedWrite {
            id,
            session: session.into(),
            method: method.into(),
            params,
            has_sender,
        };
        // Consecutive fire-and-forget moves coalesce to latest coordinates.
        q.push(make(1, "1-a", "pointer", json!({"kind":"move","x":10,"y":20,"button":"left"}), false), Some(8)).unwrap();
        q.push(make(2, "1-a", "pointer", json!({"kind":"move","x":30,"y":40,"button":"left"}), false), Some(8)).unwrap();
        // A click boundary stops coalescing.
        q.push(make(3, "1-a", "pointer", json!({"kind":"down","x":30,"y":40,"button":"left"}), false), Some(8)).unwrap();
        // Consecutive wheel deltas accumulate while preserving latest cursor position.
        q.push(make(4, "1-a", "devtoolsPointer", json!({"kind":"wheel","x":10,"y":15,"deltaX":0.0,"deltaY":60.0}), false), Some(8)).unwrap();
        q.push(make(5, "1-a", "devtoolsPointer", json!({"kind":"wheel","x":12,"y":18,"deltaX":5.0,"deltaY":40.0}), false), Some(8)).unwrap();
        // Consecutive resizes collapse to the latest viewport.
        q.push(make(6, "1-a", "resize", json!({"width":500,"height":400,"scale":1.5}), false), Some(8)).unwrap();
        q.push(make(7, "1-a", "resize", json!({"width":600,"height":450,"scale":1.5}), false), Some(8)).unwrap();
        // Requests expecting a reply are never coalesced.
        q.push(make(8, "1-a", "resize", json!({"width":700,"height":500,"scale":1.5}), true), Some(8)).unwrap();

        let mut drained = Vec::new();
        assert!(q.drain_batch(&mut drained));
        assert_eq!(drained.len(), 5);
        assert_eq!((drained[0].params["x"].as_i64(), drained[0].params["y"].as_i64()), (Some(30), Some(40)));
        assert_eq!(drained[1].params["kind"].as_str(), Some("down"));
        assert_eq!(drained[2].params["deltaX"].as_f64(), Some(5.0));
        assert_eq!(drained[2].params["deltaY"].as_f64(), Some(100.0));
        assert_eq!((drained[2].params["x"].as_i64(), drained[2].params["y"].as_i64()), (Some(12), Some(18)));
        assert_eq!(drained[3].params["width"].as_i64(), Some(600));
        assert_eq!(drained[4].params["width"].as_i64(), Some(700));
    }

    #[test]
    fn extract_frame_header_matches_only_well_formed_frame_lines() {
        assert_eq!(
            extract_frame_header(br#"{"event":"frame","session":"12-tab-1","data":{}}"#),
            Some((false, "12-tab-1"))
        );
        assert_eq!(
            extract_frame_header(br#"{"event":"devtoolsFrame","session":"12-tab-1","data":{}}"#),
            Some((true, "12-tab-1"))
        );
        assert_eq!(extract_frame_header(br#"{"event":"state","session":"12-tab-1"}"#), None);
        assert_eq!(extract_frame_header(br#"{"event":"frame","session":"bad\"key"}"#), None);
        assert_eq!(extract_frame_header(br#"{"event":"frame","session":""}"#), None);
    }

    #[test]
    fn decode_png_to_bgra_supports_rgb_rgba_grayscale_and_grayscale_alpha() {
        let encode = |color: png::ColorType, pixels: &[u8]| {
            let mut out = Vec::new();
            let mut enc = png::Encoder::new(&mut out, 2, 1);
            enc.set_color(color);
            enc.write_header().unwrap().write_image_data(pixels).unwrap();
            out
        };
        let mut scratch = Vec::new();
        let rgb = decode_png_to_bgra(&encode(png::ColorType::Rgb, &[10, 20, 30, 40, 50, 60]), 2, 1, &mut scratch).unwrap();
        assert_eq!(rgb.as_raw().as_slice(), &[30, 20, 10, 255, 60, 50, 40, 255]);

        let rgba = decode_png_to_bgra(&encode(png::ColorType::Rgba, &[10, 20, 30, 128, 40, 50, 60, 200]), 2, 1, &mut scratch).unwrap();
        assert_eq!(rgba.as_raw().as_slice(), &[30, 20, 10, 128, 60, 50, 40, 200]);

        let gray = decode_png_to_bgra(&encode(png::ColorType::Grayscale, &[77, 199]), 2, 1, &mut scratch).unwrap();
        assert_eq!(gray.as_raw().as_slice(), &[77, 77, 77, 255, 199, 199, 199, 255]);

        let ga = decode_png_to_bgra(&encode(png::ColorType::GrayscaleAlpha, &[77, 90, 199, 180]), 2, 1, &mut scratch).unwrap();
        assert_eq!(ga.as_raw().as_slice(), &[77, 77, 77, 90, 199, 199, 199, 180]);
    }

    #[test]
    fn noisy_console_and_network_events_do_not_evict_state_events() {
        let session = get(78099, "event-filter").unwrap();
        session.event("state", json!({"url":"http://localhost:3000/","loading":false}));
        for i in 0..100 {
            session.event("console", json!({"level":"log","text":format!("spam {i}")}));
            session.event("network", json!({"url":"http://localhost:3000/api","status":200}));
        }
        let first = session.events.1.try_recv().unwrap();
        assert_eq!(first["event"].as_str(), Some("state"));
        assert!(session.events.1.try_recv().is_err());
        release(&session);
    }

    #[test]
    fn agents_see_and_give_the_other_machines_address_of_a_forwarded_preview() {
        let session = get(78100, "forwarded").unwrap();
        *session.forwards.lock().unwrap() = vec![Forward { machine: "devbox".into(), port: 53211, remote: "localhost:3000".into() }];
        assert_eq!(
            session.remote_view(json!({"url":"http://localhost:53211/a?b#c","title":"App"})),
            json!({"url":"http://localhost:3000/a?b#c","title":"App","machine":"devbox"})
        );
        assert_eq!(session.remote_view(json!({"url":"http://localhost:5173/"})), json!({"url":"http://localhost:5173/"}));
        assert_eq!(session.remote_view(json!("text")), json!("text"));
        assert_eq!(session.local_url("http://localhost:3000/next"), "http://localhost:53211/next");
        assert_eq!(session.local_url("localhost:30001/x"), "localhost:30001/x");
        assert_eq!(session.local_url("/done"), "/done");
        release(&session);
    }

    #[test]
    fn a_page_keeps_its_dialog_and_the_person_can_take_control_from_an_agent() {
        let session = get(78140, "dialog-control").unwrap();
        let alert = json!({"kind": "alert", "message": "Saved", "defaultText": null, "url": "http://localhost:3000/"});
        let mut waits = std::pin::pin!(actions::unless_dialog(&session, std::future::pending::<Reply>()));
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        assert!(waits.as_mut().poll(&mut cx).is_pending());
        session.event("dialog", alert.clone());
        session.event("dialog", alert.clone());
        assert!(matches!(waits.as_mut().poll(&mut cx), std::task::Poll::Ready(Err(error)) if error.contains("an alert dialog: \"Saved\"")));
        assert_eq!(*session.dialog.lock().unwrap(), alert);
        assert_eq!(session.events.1.try_recv().unwrap(), json!({"event": "dialog", "data": alert}));
        assert!(session.events.1.try_recv().is_err());
        session.event("dialog", Value::Null);
        assert!(session.dialog.lock().unwrap().is_null());
        let _ = session.events.1.try_recv();

        // After "Leave", the page's second prompt is answered unseen; a later one asks again.
        let leave = json!({"kind": "beforeunload", "message": "", "defaultText": null, "url": "http://localhost:3000/"});
        *session.leaving.lock().unwrap() = Some(Instant::now());
        session.event("dialog", leave.clone());
        assert!(session.dialog.lock().unwrap().is_null() && session.events.1.try_recv().is_err());
        assert_eq!(std::mem::take(&mut *session.inputs.lock().unwrap()), [("dialog".to_owned(), json!({"accept": true}))]);
        session.event("dialog", leave.clone());
        assert_eq!(*session.dialog.lock().unwrap(), leave);
        assert!(session.inputs.lock().unwrap().is_empty());
        session.event("dialog", Value::Null);

        let owner = ("take-control-test".to_owned(), Some("t1".to_owned()));
        session.owner.set(owner.clone()).unwrap();
        select(&session, true);
        assert!(session.hand_over(true).is_null());
        assert!(session.take_turn(Some(&owner)).is_ok());
        assert_eq!(*session.agent.lock().unwrap(), json!({"terminal": "t1", "paused": false}));
        assert_eq!(session.hand_over(true)["paused"], true);
        assert_eq!(session.take_turn(Some(&owner)), Err(TAKEN.to_owned()));
        let elsewhere = get(78140, "other-owner").unwrap();
        elsewhere.owner.set(("take-control-test".into(), Some("t2".into()))).unwrap();
        select(&elsewhere, true);
        assert_eq!(agent_may_open(&owner), Err(TAKEN.to_owned()));
        assert!(agent_may_open(elsewhere.owner.get().unwrap()).is_ok());
        let sibling = get(78140, "same-owner").unwrap();
        sibling.owner.set(owner.clone()).unwrap();
        select(&sibling, true);
        assert!(agent_may_open(&owner).is_ok());
        select(&session, true);
        assert!(agent_may_open(&owner).is_err());
        release(&elsewhere);
        release(&sibling);
        session.release_agent();
        assert_eq!(session.agent.lock().unwrap()["paused"], true);
        assert_eq!(session.hand_over(false)["paused"], false);
        assert!(agent_may_open(&owner).is_ok());
        assert!(session.take_turn(Some(&owner)).is_ok());
        session.release_agent();
        assert!(session.agent.lock().unwrap().is_null());
        release(&session);
    }
}
