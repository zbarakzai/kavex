//! The app's Browser surface and its private helper transport. Browser policy,
//! navigation chrome, notes and agent handoff stay in the Browser mod.

mod surface;
#[cfg(test)]
mod tabs_tests;

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use gpui::{AnyElement, App, Window, div, prelude::*};
use gpui_shell::{ComponentArgs, HostError, HostModule, HostValue};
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

type Reply = Result<Value, String>;
type Sender = async_channel::Sender<Reply>;
type Acquired = (gpui::Entity<surface::Surface>, Arc<Session>);

static SERVICE: Mutex<Option<Arc<Service>>> = Mutex::new(None);
static SESSIONS: Mutex<Vec<Arc<Session>>> = Mutex::new(Vec::new());
static RECENCY: AtomicU64 = AtomicU64::new(1);
static OPEN_SEQUENCE: AtomicU64 = AtomicU64::new(0);
static SERVICE_SEQUENCE: AtomicU64 = AtomicU64::new(1);

thread_local! {
    static OPEN: std::cell::RefCell<Option<(u64, Value)>> = const { std::cell::RefCell::new(None) };
    static VIEWS: std::cell::RefCell<HashMap<String, Acquired>> = Default::default();
}

pub fn open(copy: u64, url: &str, local_startup: bool) {
    let value = json!({"url":url,"serial":OPEN_SEQUENCE.fetch_add(1, Relaxed) + 1,"localStartup":local_startup});
    OPEN.with_borrow_mut(|open| *open = Some((copy, value.clone())));
    // A new copy reads the snapshot at startup; an existing copy handles the
    // signal in its async event callback rather than mutating state in render.
    for session in all_sessions().into_iter().filter(|s| s.copy == copy) {
        session.event("open", value.clone());
    }
}

pub fn opening(copy: u64) -> Option<Value> {
    OPEN.with_borrow(|open| {
        open.as_ref()
            .filter(|(owner, _)| *owner == copy)
            .map(|(_, v)| v.clone())
    })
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
            let session = get(copy, args.string(0)?).map_err(HostError::new)?;
            select(&session, crate::mods::copy_is_shown(copy));
            Ok(HostValue::Null)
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
            if !matches!(method.as_str(), "adopt" | "annotations" | "emulation")
                && !DEVTOOLS_MOD_METHODS.contains(&method.as_str())
            {
                validate_method(&method).map_err(HostError::new)?;
            }
            let params = args
                .get(2)
                .map(crate::mods::from_host)
                .unwrap_or(Value::Null);
            Ok(async move {
                let value = session.request(&method, params).await.map_err(HostError::new)?;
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
                    .events
                    .1
                    .recv()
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
        selected: AtomicBool::new(false),
        shown: AtomicBool::new(false),
        retired: Mutex::new(false),
        generation: AtomicU64::new(0),
        recent: AtomicU64::new(0),
        viewport: Mutex::new(None),
        emulation: Mutex::new(Value::Null),
        emulation_layout: Mutex::new(None),
        ruler_guides: Mutex::new(surface::RulerGuides::default()),
        events: async_channel::bounded(64),
        frames: async_channel::bounded(1),
        dock: Dock {
            open: AtomicBool::new(false),
            viewport: Mutex::new(None),
            frames: async_channel::bounded(1),
        },
        state: Mutex::new(Value::Null),
        highlight: Mutex::new(surface::Highlight::default()),
        region: AtomicBool::new(false),
    });
    sessions.push(session.clone());
    Ok(session)
}

fn select(session: &Session, copy_shown: bool) {
    for previous in all_sessions()
        .into_iter()
        .filter(|s| s.copy == session.copy && s.key != session.key)
    {
        if previous.selected.swap(false, Relaxed) {
            previous.update_visibility(false);
        }
    }
    session.selected.store(true, Relaxed);
    session.update_visibility(copy_shown);
    session.touched();
}

pub fn visible(copies: &std::collections::HashSet<u64>) {
    for session in all_sessions() {
        session.update_visibility(copies.contains(&session.copy));
    }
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

fn release(session: &Session) {
    // Serialize retirement with request submission. A request that already
    // captured this session cannot recreate its page after the queued close.
    let mut retired = session.retired.lock().unwrap();
    *retired = true;
    session.shown.store(false, Relaxed);
    session.clear_highlight();
    if let Some(service) = session.connected() {
        let _ = service.send_control(&session.key, "visibility", json!({"visible":false}));
        let _ = service.send_control(&session.key, "close", Value::Null);
    }
    session.generation.store(0, Relaxed);
    session.events.0.close();
    session.frames.0.close();
    session.dock.open.store(false, Relaxed);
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
    OPEN.with_borrow_mut(|open| {
        if open.as_ref().is_some_and(|(owner, _)| *owner == copy) {
            *open = None;
        }
    });
}

pub fn shutdown() {
    if let Some(service) = SERVICE.lock().unwrap().take() {
        service.write.close();
        std::thread::spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(5);
            let mut child = service.child.lock().unwrap();
            while Instant::now() < deadline {
                if child.try_wait().ok().flatten().is_some() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            let _ = child.kill();
            let _ = child.wait();
        });
    }
}

pub async fn agent(method: &str, params: Value) -> Reply {
    let sessions = all_sessions();
    let usable = |s: &&Arc<Session>| s.generation.load(Relaxed) != 0 && s.shown.load(Relaxed);
    if method == "list" {
        return Ok(Value::Array(
            sessions
                .iter()
                .filter(usable)
                .filter_map(|s| {
                    let state = s.state.lock().unwrap().clone();
                    local_address(state["url"].as_str()?)
                        .then(|| json!({"session":s.key,"state":state}))
                })
                .collect(),
        ));
    }
    validate_method(method)?;
    let session = agent_target(&sessions, params["session"].as_str())
        .ok_or("no active Browser preview; open a local page in Kavex first")?;
    if method == "navigate" && !params["url"].as_str().is_some_and(local_address) {
        return Err("agent browser commands are limited to visible localhost previews".into());
    }
    let mut params = params.as_object().cloned().unwrap_or_default();
    params.remove("session");
    params.insert("localOnly".into(), Value::Bool(true));
    session.request(method, Value::Object(params)).await
}

fn agent_target<'a>(sessions: &'a [Arc<Session>], asked: Option<&str>) -> Option<&'a Session> {
    sessions
        .iter()
        .map(Arc::as_ref)
        .filter(|session| {
            session.shown.load(Relaxed)
                && session.generation.load(Relaxed) != 0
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

struct Session {
    key: String,
    copy: u64,
    recent: AtomicU64,
    selected: AtomicBool,
    shown: AtomicBool,
    retired: Mutex<bool>,
    generation: AtomicU64,
    viewport: Mutex<Option<Viewport>>,
    emulation: Mutex<Value>,
    emulation_layout: Mutex<Option<(Viewport, Rect)>>,
    ruler_guides: Mutex<surface::RulerGuides>,
    events: (async_channel::Sender<Value>, async_channel::Receiver<Value>),
    frames: (
        async_channel::Sender<FrameUpdate>,
        async_channel::Receiver<FrameUpdate>,
    ),
    state: Mutex<Value>,
    dock: Dock,
    highlight: Mutex<surface::Highlight>,
    region: AtomicBool,
}

struct Dock {
    open: AtomicBool,
    viewport: Mutex<Option<Viewport>>,
    frames: (
        async_channel::Sender<FrameUpdate>,
        async_channel::Receiver<FrameUpdate>,
    ),
}

impl Session {
    fn touched(&self) {
        self.recent.store(RECENCY.fetch_add(1, Relaxed), Relaxed);
    }

    async fn request(&self, method: &str, params: Value) -> Reply {
        let (service, recv) = {
            let retired = self.retired.lock().unwrap();
            if *retired {
                return Err("the browser preview closed".into());
            }
            if params["localOnly"] == true && !self.shown.load(Relaxed) {
                return Err(
                    "agent browser commands are limited to visible localhost previews".into(),
                );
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
        if !*retired
            && self.shown.load(Relaxed)
            && let Some(service) = self.connected()
        {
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
                _ => return,
            }
        } else {
            method
        };
        self.input(method, params);
    }

    fn update_visibility(&self, copy_shown: bool) {
        let retired = self.retired.lock().unwrap();
        let shown = !*retired && copy_shown && self.selected.load(Relaxed);
        if self.shown.swap(shown, Relaxed) != shown {
            if !shown {
                self.region.store(false, Relaxed);
                self.clear_highlight();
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
        if event == "devtools" {
            let open = data["open"] == true;
            self.dock.open.store(open, Relaxed);
            if open {
                if let Some(viewport) = *self.dock.viewport.lock().unwrap()
                    && let Some(service) = self.connected()
                {
                    self.send_dock_viewport(&service, viewport);
                }
            } else {
                let _ = self.dock.frames.0.force_send(FrameUpdate::Clear);
            }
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

struct Service {
    generation: u64,
    child: Mutex<Child>,
    write: async_channel::Sender<Value>,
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
        let mut input = child.stdin.take().ok_or("Browser helper has no stdin")?;
        // Bound ordinary input, but don't drop a visibility transition or close
        // behind a burst of pointer events. All messages still go out in order.
        let (write, messages) = async_channel::unbounded::<Value>();
        let service = Arc::new(Self {
            generation: SERVICE_SEQUENCE.fetch_add(1, Relaxed),
            child: Mutex::new(child),
            write,
            pending: Mutex::new(HashMap::new()),
            next: AtomicU64::new(1),
            alive: AtomicBool::new(true),
        });
        let receiver = service.clone();
        std::thread::spawn(move || {
            let mut reader = BufReader::new(out);
            let mut bytes = Vec::new();
            loop {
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
                if let Ok(message) = serde_json::from_slice::<Value>(&bytes) {
                    receiver.receive(message);
                }
            }
            receiver.disconnect();
        });
        let writer = service.clone();
        std::thread::spawn(move || {
            while let Ok(message) = messages.recv_blocking() {
                if serde_json::to_writer(&mut input, &message).is_err()
                    || input.write_all(b"\n").is_err()
                {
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
        if self.write.len() >= 128 {
            return Err("browser helper is busy".into());
        }
        self.enqueue(session, method, params, sender)
    }

    fn send_control(&self, session: &str, method: &str, params: Value) -> Result<(), String> {
        self.enqueue(session, method, params, None)
    }

    fn enqueue(
        &self,
        session: &str,
        method: &str,
        params: Value,
        sender: Option<Sender>,
    ) -> Result<(), String> {
        if !self.alive.load(Relaxed) {
            return Err("browser helper disconnected".into());
        }
        let id = self.next.fetch_add(1, Relaxed);
        if let Some(sender) = sender {
            self.pending.lock().unwrap().insert(id, sender);
        }
        let params = if params.is_object() {
            params
        } else {
            json!({})
        };
        if self
            .write
            .try_send(json!({"id":id,"session":session,"method":method,"params":params}))
            .is_err()
        {
            self.pending.lock().unwrap().remove(&id);
            return Err("browser helper is busy".into());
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

    fn disconnect(&self) {
        if !self.alive.swap(false, Relaxed) {
            return;
        }
        self.write.close();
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

fn frame(data: &Value) -> Option<Frame> {
    let width = u32::try_from(data["width"].as_u64()?).ok()?;
    let height = u32::try_from(data["height"].as_u64()?).ok()?;
    if width == 0 || height == 0 || width > MAX_SIDE || height > MAX_SIDE {
        return None;
    }
    let emulated = data["emulated"] == true;
    let css_size = if let Some(viewport) = data.get("viewport") {
        let w = u32::try_from(viewport["width"].as_u64()?).ok()?;
        let h = u32::try_from(viewport["height"].as_u64()?).ok()?;
        let (max_width, max_height) = if emulated { (MAX_SIDE, MAX_SIDE) } else { (MAX_CSS_WIDTH, MAX_CSS_HEIGHT) };
        if !(1..=max_width).contains(&w) || !(1..=max_height).contains(&h) {
            return None;
        }
        (w, h)
    } else {
        // Older helpers sent CSS-sized images with no separate viewport.
        (width, height)
    };
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data["png"].as_str()?)
        .ok()?;
    let mut reader =
        image::ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Png);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(width);
    limits.max_image_height = Some(height);
    limits.max_alloc = Some(u64::from(width) * u64::from(height) * 8 + 4 * 1024 * 1024);
    reader.limits(limits);
    let mut rgba = reader.decode().ok()?.into_rgba8();
    if rgba.dimensions() != (width, height) {
        return None;
    }
    for pixel in rgba.chunks_exact_mut(4) {
        pixel.swap(0, 2);
    }
    Some(Frame {
        image: Arc::new(gpui::RenderImage::new(smallvec::smallvec![
            image::Frame::new(rgba),
        ])),
        css_size,
        emulated,
        visual_scale: data["visualScale"].as_f64().filter(|scale| (0.01..=100.).contains(scale))
            .map_or(1., |scale| scale as f32),
    })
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
        .ok_or("Browser helper is not installed. See the Kavex Browser setup guide.")?;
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
    command.arg(helper).arg("--profile").arg(profile);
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
        for method in DEVTOOLS_MOD_METHODS {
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
            agent_target(&sessions, None).map(|s| s.key.as_str()),
            Some(older.key.as_str())
        );
        assert!(agent_target(&sessions, Some(&latest.key)).is_none());
    }
}
