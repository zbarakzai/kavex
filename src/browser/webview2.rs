//! Native Windows browser engine backed by Microsoft Edge WebView2
//! (`ICoreWebView2CompositionController`) composited directly into GPUI's
//! DirectComposition visual tree with zero pixel copies.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use gpui::{App, Bounds, Pixels, Point, Window};
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use serde_json::{Value, json};
use windows_sys::Win32::Foundation::HWND;
use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetFocus, GetKeyState, SetFocus};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    IsChild, PostMessageW, SystemParametersInfoW, SPI_GETWHEELSCROLLCHARS, SPI_GETWHEELSCROLLLINES, WM_KEYDOWN, WM_KEYUP,
    WM_SYSKEYDOWN, WM_SYSKEYUP,
};

use super::native_common::{
    CURSOR_CROSSHAIR, CURSOR_DEFAULT, CURSOR_EW, CURSOR_HAND, CURSOR_IBEAM, CURSOR_MOVE,
    CURSOR_NESW, CURSOR_NOT_ALLOWED, CURSOR_NS, CURSOR_NWSE, CURSOR_WAIT, LOCAL_ERROR,
    MAX_ANNOTATIONS, MAX_RECORDS, READ_PAGE_JS, SELECT_ALL_JS, STYLE_FIELDS, crop_and_save_png,
    cdp_modifier_mask, normalize_url, now_ms, origin_rect, rect_key, scheme_media,
};
pub(crate) use super::native_common::CapturedSurface;
use super::webview2_com::{
    self, AcceleratorKeyEvent, BOUNDS_MODE_USE_RAW_PIXELS, ComPtr, CoreWebView2Color,
    KEY_EVENT_KEY_DOWN, KEY_EVENT_KEY_UP, KEY_EVENT_SYSTEM_KEY_DOWN, KEY_EVENT_SYSTEM_KEY_UP,
    MOVE_FOCUS_PROGRAMMATIC, NewWindowRequestedEvent, WebView2, WebView2CompositionController,
    WebView2Environment, WinPoint, WinRect, web_error_message,
};
use super::actions::unless_dialog;
use super::{FrameUpdate, Session, Viewport, local_address};

const NAV_TIMEOUT: Duration = Duration::from_secs(12);
const POPUP_TIMEOUT: Duration = Duration::from_secs(5);

fn map_system_cursor_id(id: u32) -> u8 {
    match id {
        32513 => CURSOR_IBEAM,
        32649 => CURSOR_HAND,
        32515 => CURSOR_CROSSHAIR,
        32644 => CURSOR_EW,
        32645 => CURSOR_NS,
        32642 => CURSOR_NWSE,
        32643 => CURSOR_NESW,
        32646 => CURSOR_MOVE,
        32648 => CURSOR_NOT_ALLOWED,
        32514 | 32650 => CURSOR_WAIT,
        _ => CURSOR_DEFAULT,
    }
}

static HOST_READY: AtomicBool = AtomicBool::new(false);
static VISIBLE_SURFACE_COUNT: AtomicU64 = AtomicU64::new(0);
static NEXT_UUID: AtomicU64 = AtomicU64::new(1);
static UI_TX: Mutex<Option<async_channel::Sender<UiMsg>>> = Mutex::new(None);
static UNAVAILABLE_REASON: Mutex<Option<String>> = Mutex::new(None);

enum UiMsg {
    Request {
        session: Arc<Session>,
        method: String,
        params: Value,
        reply: async_channel::Sender<Result<Value, String>>,
    },
    Visibility {
        key: String,
        visible: bool,
    },
    Close {
        key: String,
    },
    CaptureVisible {
        reply: async_channel::Sender<Vec<CapturedSurface>>,
    },
    Shutdown,
}

#[derive(Clone, Copy, PartialEq)]
struct SurfaceLayout {
    hwnd: isize,
    clip_phys: [f32; 4],
    fit_phys: [f32; 4], // [left, top, width, height]
    viewport: Viewport,
    scale: f32,
    win_origin: (f32, f32),
    focused: bool,
}

#[derive(Clone)]
struct EmulationConfig {
    enabled: bool,
    width: u32,
    height: u32,
    scale_manual: Option<f32>,
    dpr: f32,
    touch: bool,
    mobile: bool,
    xray: bool,
    rulers: bool,
    ua_profile: String,
}

impl Default for EmulationConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            width: 0,
            height: 0,
            scale_manual: None,
            dpr: 0.0,
            touch: false,
            mobile: false,
            xray: false,
            rulers: false,
            ua_profile: "none".to_owned(),
        }
    }
}

impl EmulationConfig {
    fn to_event_value(&self) -> Value {
        if !self.enabled {
            return json!({ "enabled": false });
        }
        let mut obj = json!({
            "enabled": true,
            "width": self.width,
            "height": self.height,
            "dpr": self.dpr,
            "touch": self.touch,
            "mobile": self.mobile,
            "xray": self.xray,
            "rulers": self.rulers,
            "uaProfile": self.ua_profile,
        });
        if let Some(s) = self.scale_manual {
            obj["scale"] = json!(s);
        } else {
            obj["scale"] = json!("fit");
        }
        obj
    }
}

struct PendingPopup {
    opener_key: String,
    uri: String,
    args: NewWindowRequestedEvent,
    deferral: webview2_com::Deferral,
    created: Instant,
}

struct DockInstance {
    controller: WebView2CompositionController,
    webview: WebView2,
    surface: gpui_windows::CompositionSurface,
    visible: bool,
    last_layout: Option<SurfaceLayout>,
    hwnd: isize,
}

struct WebViewTab {
    session: Arc<Session>,
    key: String,
    hwnd: isize,
    controller: WebView2CompositionController,
    webview: WebView2,
    surface: gpui_windows::CompositionSurface,
    visible: bool,
    last_layout: Option<SurfaceLayout>,
    loading: bool,
    error: Option<String>,
    policy_error: Option<String>,
    requested: Option<String>,
    local_only: bool,
    document_epoch: u64,
    last_state_json: String,
    nav_waiters: Vec<async_channel::Sender<()>>,
    viewport: Viewport,
    emulation: EmulationConfig,
    scheme: &'static str,
    inspecting: bool,
    space_held: bool,
    selection_namespace: String,
    world_context_id: Option<i64>,
    world_ready: bool,
    inspector_epoch: u64,
    annotation_revision: u64,
    pointer: super::native_common::InspectorPointer,
    hover_additive: bool,
    hover_key: String,
    annotation_key: String,
    anchor_key: String,
    managed_annotations: bool,
    selected: Vec<Value>,
    pins: Vec<Value>,
    draft_number: u64,
    region_evidence: HashMap<String, Value>,
    console: VecDeque<Value>,
    network: VecDeque<Value>,
    network_by_id: HashMap<String, usize>,
    cdp_receivers: Vec<ComPtr>,
    popup_gesture: Option<(Instant, bool)>,
    touching: bool,
    dock: Option<DockInstance>,
    // The page's open alert, confirm, prompt or beforeunload, held until answered.
    dialog: Option<(webview2_com::ScriptDialogEvent, webview2_com::Deferral)>,
}

struct QueuedRequest {
    session: Arc<Session>,
    method: String,
    params: Value,
    reply: async_channel::Sender<Result<Value, String>>,
}

#[derive(Default)]
struct TabQueue {
    running: bool,
    items: VecDeque<QueuedRequest>,
}

struct WebView2Host {
    default_hwnd: isize,
    env: Option<WebView2Environment>,
    env_creating: bool,
    env_waiters: Vec<async_channel::Sender<Result<WebView2Environment, String>>>,
    tabs: HashMap<String, Rc<RefCell<WebViewTab>>>,
    pending_layouts: HashMap<(String, bool), SurfaceLayout>,
    queues: HashMap<String, TabQueue>,
    dock_queues: HashMap<String, TabQueue>,
    popups: HashMap<String, PendingPopup>,
    saved_urls: HashMap<String, String>,
    saved_loaded: bool,
    profile_dir: PathBuf,
    evidence_dir: PathBuf,
}

impl WebView2Host {
    fn new(default_hwnd: isize) -> Self {
        let profile_dir = crate::mods::app_dir().join("browser");
        let evidence_dir = profile_dir.join("evidence");
        Self {
            default_hwnd,
            env: None,
            env_creating: false,
            env_waiters: Vec::new(),
            tabs: HashMap::new(),
            pending_layouts: HashMap::new(),
            queues: HashMap::new(),
            dock_queues: HashMap::new(),
            popups: HashMap::new(),
            saved_urls: HashMap::new(),
            saved_loaded: false,
            profile_dir,
            evidence_dir,
        }
    }

    fn load_saved(&mut self) {
        if self.saved_loaded {
            return;
        }
        self.saved_loaded = true;
        let path = self.profile_dir.join("tabs.json");
        let Ok(raw) = std::fs::read_to_string(path) else {
            return;
        };
        let Ok(Value::Array(entries)) = serde_json::from_str::<Value>(&raw) else {
            return;
        };
        for item in entries.into_iter().rev().take(100).rev() {
            if let Some(arr) = item.as_array()
                && arr.len() == 2
                && let (Some(id), Some(url)) = (arr[0].as_str(), arr[1].as_str())
                && id.len() <= 200
                && let Ok(norm) = normalize_url(url)
            {
                self.saved_urls.insert(id.to_owned(), norm);
            }
        }
    }

    fn save_url(&mut self, key: &str, url: &str) {
        let prev = self.saved_urls.get(key).map(String::as_str);
        if url.is_empty() || url == "about:blank" {
            if prev.is_none() {
                return;
            }
            self.saved_urls.remove(key);
        } else {
            if prev == Some(url) {
                return;
            }
            self.saved_urls.insert(key.to_owned(), url.to_owned());
        }
        while self.saved_urls.len() > 100 {
            if let Some(k) = self.saved_urls.keys().next().cloned() {
                self.saved_urls.remove(&k);
            } else {
                break;
            }
        }
        let pairs: Vec<(&String, &String)> = self.saved_urls.iter().collect();
        if let Ok(data) = serde_json::to_string(&pairs) {
            let _ = std::fs::create_dir_all(&self.profile_dir);
            let path = self.profile_dir.join("tabs.json");
            let tmp = self.profile_dir.join("tabs.json.tmp");
            if std::fs::write(&tmp, data).is_ok() {
                let _ = std::fs::rename(&tmp, &path);
            }
        }
    }

    fn recount_visible(&self) {
        let mut count = 0u64;
        for tab in self.tabs.values() {
            let t = tab.borrow();
            if t.visible {
                count += 1;
            }
            if t.dock.as_ref().is_some_and(|d| d.visible) {
                count += 1;
            }
        }
        VISIBLE_SURFACE_COUNT.store(count, Relaxed);
    }
}

thread_local! {
    static HOST: RefCell<Option<WebView2Host>> = const { RefCell::new(None) };
}

fn env_forces_helper() -> bool {
    std::env::var("KAVEX_BROWSER_BACKEND")
        .is_ok_and(|v| v.eq_ignore_ascii_case("helper") || v.eq_ignore_ascii_case("playwright"))
}

fn backend_forced_helper() -> bool {
    env_forces_helper() || std::env::var("GPUI_DISABLE_DIRECT_COMPOSITION").is_ok()
}

pub(crate) fn is_enabled() -> bool {
    !backend_forced_helper() && HOST_READY.load(Relaxed)
}

pub(crate) fn unavailable_reason() -> Option<String> {
    if env_forces_helper() {
        return Some("Browser helper is not installed (KAVEX_BROWSER_BACKEND=helper is set).".into());
    }
    if std::env::var("GPUI_DISABLE_DIRECT_COMPOSITION").is_ok() {
        return Some("Native browser unavailable: Windows DirectComposition is disabled (GPUI_DISABLE_DIRECT_COMPOSITION is set).".into());
    }
    if let Some(reason) = UNAVAILABLE_REASON.lock().unwrap().clone() {
        return Some(reason);
    }
    if !HOST_READY.load(Relaxed) && webview2_com::find_runtime_dll().is_none() {
        return Some("Native browser unavailable: Microsoft Edge WebView2 Runtime is not installed.".into());
    }
    None
}

pub(crate) fn has_visible_surfaces() -> bool {
    is_enabled() && VISIBLE_SURFACE_COUNT.load(Relaxed) > 0
}

pub(crate) fn window_hwnd(window: &Window) -> Option<isize> {
    let handle = HasWindowHandle::window_handle(window).ok()?;
    match handle.as_raw() {
        RawWindowHandle::Win32(h) => Some(h.hwnd.get()),
        _ => None,
    }
}

pub(crate) fn attach_window(window: &Window, cx: &mut App) {
    if backend_forced_helper() {
        return;
    }
    let Some(hwnd) = window_hwnd(window) else {
        *UNAVAILABLE_REASON.lock().unwrap() =
            Some("Native browser unavailable: could not attach WebView2 to this window.".into());
        return;
    };
    if webview2_com::find_runtime_dll().is_none() {
        tracing::info!("Edge WebView2 Runtime not found; native WebView2 browser unavailable");
        *UNAVAILABLE_REASON.lock().unwrap() =
            Some("Native browser unavailable: Microsoft Edge WebView2 Runtime is not installed.".into());
        return;
    }
    // Verify DirectComposition host exists for this HWND before enabling.
    if gpui_windows::CompositionSurface::new(hwnd).is_none() {
        tracing::info!("DirectComposition unavailable for HWND; native WebView2 browser unavailable");
        *UNAVAILABLE_REASON.lock().unwrap() =
            Some("Native browser unavailable: Windows DirectComposition is unavailable on this graphics driver or display.".into());
        return;
    }
    *UNAVAILABLE_REASON.lock().unwrap() = None;
    HOST.with(|slot| {
        let mut slot = slot.borrow_mut();
        if let Some(host) = slot.as_mut() {
            host.default_hwnd = hwnd;
        } else {
            *slot = Some(WebView2Host::new(hwnd));
        }
    });
    let mut tx_guard = UI_TX.lock().unwrap();
    if tx_guard.is_none() {
        let (tx, rx) = async_channel::unbounded::<UiMsg>();
        *tx_guard = Some(tx);
        drop(tx_guard);
        cx.spawn(async move |cx| {
            while let Ok(msg) = rx.recv().await {
                match msg {
                    UiMsg::Request {
                        session,
                        method,
                        params,
                        reply,
                    } => {
                        let _ = cx.update(|cx| {
                            enqueue_request(session, method, params, reply, cx);
                        });
                    }
                    UiMsg::Visibility { key, visible } => {
                        let _ = cx.update(|_| set_visibility_ui(&key, visible));
                    }
                    UiMsg::Close { key } => {
                        let _ = cx.update(|_| close_session_ui(&key));
                    }
                    UiMsg::CaptureVisible { reply } => {
                        let _ = cx.update(|cx| {
                            cx.spawn(async move |_| {
                                let captured = capture_visible_ui().await;
                                let _ = reply.try_send(captured);
                            })
                            .detach();
                        });
                    }
                    UiMsg::Shutdown => {
                        let _ = cx.update(|_| shutdown_ui());
                        break;
                    }
                }
            }
        })
        .detach();
    }
    HOST_READY.store(true, Relaxed);
}

fn is_dock_method(method: &str) -> bool {
    matches!(
        method,
        "devtoolsOpen"
            | "devtoolsClose"
            | "devtoolsInspect"
            | "devtoolsPointer"
            | "devtoolsKey"
            | "devtoolsText"
            | "devtoolsClipboard"
    )
}

fn modifiers_key(value: Option<&Value>) -> String {
    let Some(arr) = value.and_then(Value::as_array) else {
        return String::new();
    };
    let mut mods: Vec<String> = arr
        .iter()
        .filter_map(Value::as_str)
        .map(str::to_ascii_lowercase)
        .collect();
    mods.sort();
    mods.dedup();
    mods.join(",")
}

fn viewport_key(value: Option<&Value>) -> (Option<u64>, Option<u64>) {
    let Some(obj) = value.and_then(Value::as_object) else {
        return (None, None);
    };
    (
        obj.get("width").and_then(Value::as_u64),
        obj.get("height").and_then(Value::as_u64),
    )
}

/// Coalesce redundant queued requests (e.g. bursty pointer moves, wheel scrolls,
/// annotation refreshes) just like `browser-helper/controller.mjs` so heavy pages
/// never back up and clicks are never dropped or raced by mouse jitter.
fn try_coalesce_queued(
    prev_method: &str,
    prev_params: &Value,
    method: &str,
    params: &Value,
) -> Option<Value> {
    if prev_method != method
        || prev_params["localOnly"] == true
        || params["localOnly"] == true
        || prev_params["localStartup"] == true
        || params["localStartup"] == true
    {
        return None;
    }
    if matches!(method, "pointer" | "devtoolsPointer") {
        let prev_kind = prev_params["kind"].as_str();
        let next_kind = params["kind"].as_str();
        if prev_kind == Some("move")
            && next_kind == Some("move")
            && prev_params["button"] == params["button"]
            && prev_params["x"].as_f64().is_some_and(f64::is_finite)
            && prev_params["y"].as_f64().is_some_and(f64::is_finite)
            && params["x"].as_f64().is_some_and(f64::is_finite)
            && params["y"].as_f64().is_some_and(f64::is_finite)
            && modifiers_key(prev_params.get("modifiers")) == modifiers_key(params.get("modifiers"))
            && viewport_key(prev_params.get("viewport")) == viewport_key(params.get("viewport"))
        {
            return Some(params.clone());
        }
        if prev_kind == Some("wheel")
            && next_kind == Some("wheel")
            && prev_params["x"].as_f64().is_some_and(f64::is_finite)
            && prev_params["y"].as_f64().is_some_and(f64::is_finite)
            && params["x"].as_f64().is_some_and(f64::is_finite)
            && params["y"].as_f64().is_some_and(f64::is_finite)
            && modifiers_key(prev_params.get("modifiers")) == modifiers_key(params.get("modifiers"))
            && viewport_key(prev_params.get("viewport")) == viewport_key(params.get("viewport"))
        {
            let dx = prev_params["deltaX"].as_f64().unwrap_or(0.0)
                + params["deltaX"].as_f64().unwrap_or(0.0);
            let dy = prev_params["deltaY"].as_f64().unwrap_or(0.0)
                + params["deltaY"].as_f64().unwrap_or(0.0);
            if dx.is_finite() && dy.is_finite() {
                let mut merged = params.clone();
                merged["deltaX"] = json!(dx);
                merged["deltaY"] = json!(dy);
                return Some(merged);
            }
        }
    }
    if matches!(method, "annotations" | "__refreshGeometry") {
        return Some(params.clone());
    }
    None
}

fn enqueue_request(
    session: Arc<Session>,
    method: String,
    params: Value,
    reply: async_channel::Sender<Result<Value, String>>,
    cx: &mut App,
) {
    // Stop and close bypass the per-tab queue so they can interrupt a long navigation immediately.
    // A page script can run until its timeout, so it never holds the queue either.
    if matches!(method.as_str(), "stop" | "close" | "script" | "dialog") {
        cx.spawn(async move |_| {
            let res = handle_request(session, &method, params).await;
            let _ = reply.try_send(res);
        })
        .detach();
        return;
    }

    let key = session.key.clone();
    let is_dock = is_dock_method(&method);
    let should_spawn = HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            let _ = reply.try_send(Err("WebView2 host closed".to_owned()));
            return false;
        };
        let queues = if is_dock {
            &mut host.dock_queues
        } else {
            &mut host.queues
        };
        let queue = queues.entry(key.clone()).or_default();
        if let Some(last) = queue.items.back_mut()
            && let Some(merged) = try_coalesce_queued(&last.method, &last.params, &method, &params)
        {
            let _ = last.reply.try_send(Ok(Value::Null));
            last.params = merged;
            last.reply = reply;
            return false;
        }
        queue.items.push_back(QueuedRequest {
            session,
            method,
            params,
            reply,
        });
        if queue.running {
            false
        } else {
            queue.running = true;
            true
        }
    });

    if should_spawn {
        cx.spawn(async move |_| {
            loop {
                let next = HOST.with(|slot| {
                    let mut borrow = slot.borrow_mut();
                    let host = borrow.as_mut()?;
                    let queues = if is_dock {
                        &mut host.dock_queues
                    } else {
                        &mut host.queues
                    };
                    let queue = queues.get_mut(&key)?;
                    if let Some(item) = queue.items.pop_front() {
                        Some(item)
                    } else {
                        queue.running = false;
                        queues.remove(&key);
                        None
                    }
                });
                let Some(item) = next else {
                    break;
                };
                let request = handle_request(item.session.clone(), &item.method, item.params);
                // A page showing a dialog answers none of these, and must not hold the requests behind them.
                let needs_page = matches!(
                    item.method.as_str(),
                    "screenshot" | "snapshot" | "pick" | "annotations" | "pointer" | "key" | "text" | "clipboard" | "__refreshGeometry"
                );
                let res = if needs_page { unless_dialog(&item.session, request).await } else { request.await };
                let _ = item.reply.try_send(res);
            }
        })
        .detach();
    }
}

pub(crate) async fn request(
    session: Arc<Session>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let tx = UI_TX
        .lock()
        .unwrap()
        .clone()
        .ok_or_else(|| "WebView2 host unavailable".to_owned())?;
    let (reply_tx, reply_rx) = async_channel::bounded(1);
    tx.send(UiMsg::Request {
        session,
        method: method.to_owned(),
        params,
        reply: reply_tx,
    })
    .await
    .map_err(|_| "WebView2 host disconnected".to_owned())?;
    reply_rx
        .recv()
        .await
        .map_err(|_| "WebView2 request cancelled".to_owned())?
}

pub(crate) fn fire_request(session: Arc<Session>, method: &str, params: Value) {
    if let Some(tx) = UI_TX.lock().unwrap().clone() {
        let (reply, _) = async_channel::bounded(1);
        let _ = tx.try_send(UiMsg::Request {
            session,
            method: method.to_owned(),
            params,
            reply,
        });
    }
}

pub(crate) fn set_visibility(key: &str, visible: bool) {
    if let Some(tx) = UI_TX.lock().unwrap().clone() {
        let _ = tx.try_send(UiMsg::Visibility {
            key: key.to_owned(),
            visible,
        });
    }
}

pub(crate) fn close_session(key: &str) {
    if let Some(tx) = UI_TX.lock().unwrap().clone() {
        let _ = tx.try_send(UiMsg::Close {
            key: key.to_owned(),
        });
    }
}

pub(crate) fn shutdown() {
    if let Some(tx) = UI_TX.lock().unwrap().clone() {
        let _ = tx.try_send(UiMsg::Shutdown);
    }
}

pub(crate) async fn capture_visible_surfaces() -> Vec<CapturedSurface> {
    let Some(tx) = UI_TX.lock().unwrap().clone() else {
        return Vec::new();
    };
    let (reply_tx, reply_rx) = async_channel::bounded(1);
    if tx
        .send(UiMsg::CaptureVisible { reply: reply_tx })
        .await
        .is_err()
    {
        return Vec::new();
    }
    reply_rx.recv().await.unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Direct UI-thread fast paths (called synchronously from Surface)
// ---------------------------------------------------------------------------

pub(super) fn surface_ready(key: &str, dock: bool) -> bool {
    HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return false;
        };
        let Some(tab) = host.tabs.get(key) else {
            return false;
        };
        let t = tab.borrow();
        if dock {
            t.dock.is_some()
        } else {
            t.error.is_none()
        }
    })
}

pub(super) fn sync_surface_layout(
    key: &str,
    dock: bool,
    hwnd: isize,
    fit: Bounds<Pixels>,
    clip: Bounds<Pixels>,
    viewport: Viewport,
    scale: f32,
    win_origin: Point<Pixels>,
    focused: bool,
) {
    let layout = SurfaceLayout {
        hwnd,
        clip_phys: [
            (f32::from(clip.origin.x) * scale).round(),
            (f32::from(clip.origin.y) * scale).round(),
            (f32::from(clip.origin.x + clip.size.width) * scale).round(),
            (f32::from(clip.origin.y + clip.size.height) * scale).round(),
        ],
        fit_phys: [
            (f32::from(fit.origin.x) * scale).round(),
            (f32::from(fit.origin.y) * scale).round(),
            (f32::from(fit.size.width) * scale).round().max(1.0),
            (f32::from(fit.size.height) * scale).round().max(1.0),
        ],
        viewport,
        scale,
        win_origin: (f32::from(win_origin.x), f32::from(win_origin.y)),
        focused,
    };
    HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            return;
        };
        host.default_hwnd = hwnd;
        host.pending_layouts.insert((key.to_owned(), dock), layout);
        if let Some(tab) = host.tabs.get(key).cloned() {
            let mut t = tab.borrow_mut();
            if dock {
                apply_dock_layout(&mut t, layout);
            } else {
                apply_tab_layout(&mut t, layout);
            }
            drop(t);
            host.recount_visible();
        }
    });
}

fn apply_tab_layout(tab: &mut WebViewTab, layout: SurfaceLayout) {
    if let Ok(true) = tab.surface.sync_host() {
        let _ = tab.controller.set_root_visual_target(tab.surface.visual_ptr());
    }
    let visible = tab.session.shown.load(Relaxed) && tab.error.is_none();
    let prev_origin = tab.last_layout.map(|l| l.win_origin);
    let prev_scale = tab.last_layout.map(|l| l.scale);
    let prev_fit = tab.last_layout.map(|l| l.fit_phys);
    let [fit_l, fit_t, fit_w, fit_h] = layout.fit_phys;
    let (wv_w, wv_h, sx, sy) = if tab.emulation.enabled && tab.emulation.width > 0 && tab.emulation.height > 0 {
        let ew = (tab.emulation.width as f32 * layout.scale).round().max(1.0);
        let eh = (tab.emulation.height as f32 * layout.scale).round().max(1.0);
        (ew, eh, fit_w / ew, fit_h / eh)
    } else {
        (fit_w, fit_h, 1.0, 1.0)
    };
    if prev_scale != Some(layout.scale) {
        tab.controller.set_rasterization_scale(layout.scale as f64);
    }
    if prev_fit != Some(layout.fit_phys) || tab.emulation.enabled {
        let rect = WinRect {
            left: fit_l as i32,
            top: fit_t as i32,
            right: (fit_l + wv_w) as i32,
            bottom: (fit_t + wv_h) as i32,
        };
        let _ = tab.controller.set_bounds(rect);
    }
    let _ = tab
        .surface
        .set_layout(layout.clip_phys, [fit_l, fit_t], [sx, sy], visible);
    if tab.visible != visible {
        tab.visible = visible;
        let _ = tab.controller.set_is_visible(visible);
    }
    if prev_origin != Some(layout.win_origin) {
        let _ = tab.controller.notify_parent_window_position_changed();
    }
    tab.viewport = layout.viewport;
    tab.last_layout = Some(layout);
}

fn apply_dock_layout(tab: &mut WebViewTab, layout: SurfaceLayout) {
    let visible = tab.session.shown.load(Relaxed) && tab.session.dock.open.load(Relaxed);
    let Some(dock) = tab.dock.as_mut() else {
        return;
    };
    if let Ok(true) = dock.surface.sync_host() {
        let _ = dock.controller.set_root_visual_target(dock.surface.visual_ptr());
    }
    let [fit_l, fit_t, fit_w, fit_h] = layout.fit_phys;
    if dock.last_layout.map(|l| l.scale) != Some(layout.scale) {
        dock.controller.set_rasterization_scale(layout.scale as f64);
    }
    if dock.last_layout.map(|l| l.fit_phys) != Some(layout.fit_phys) {
        let _ = dock.controller.set_bounds(WinRect {
            left: fit_l as i32,
            top: fit_t as i32,
            right: (fit_l + fit_w) as i32,
            bottom: (fit_t + fit_h) as i32,
        });
    }
    let _ = dock
        .surface
        .set_layout(layout.clip_phys, [fit_l, fit_t], [1.0, 1.0], visible);
    if dock.visible != visible {
        dock.visible = visible;
        let _ = dock.controller.set_is_visible(visible);
    }
    if dock.last_layout.map(|l| l.win_origin) != Some(layout.win_origin) {
        let _ = dock.controller.notify_parent_window_position_changed();
    }
    dock.last_layout = Some(layout);
}

pub(super) fn send_mouse(
    key: &str,
    dock: bool,
    kind: i32,
    virtual_keys: u32,
    mouse_data: u32,
    position: Point<Pixels>,
    fit: Bounds<Pixels>,
    scale: f32,
) -> bool {
    HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return false;
        };
        let Some(tab) = host.tabs.get(key) else {
            return false;
        };
        let mut t = tab.borrow_mut();
        if !dock && t.emulation.touch && kind != webview2_com::MOUSE_WHEEL && kind != webview2_com::MOUSE_HORIZONTAL_WHEEL && kind != webview2_com::MOUSE_LEAVE {
            // Let touch emulation route through CDP Input.dispatchTouchEvent.
            return false;
        }
        if !dock && matches!(kind, webview2_com::MOUSE_LEFT_DOWN | webview2_com::MOUSE_MIDDLE_DOWN | webview2_com::MOUSE_RIGHT_DOWN) {
            let activate = kind != webview2_com::MOUSE_MIDDLE_DOWN
                && (virtual_keys & webview2_com::VK_CONTROL) == 0;
            t.popup_gesture = Some((Instant::now() + Duration::from_secs(2), activate));
        }
        let local_pt = if kind == webview2_com::MOUSE_LEAVE {
            WinPoint { x: 0, y: 0 }
        } else {
            let rel_x = f32::from(position.x - fit.origin.x) * scale;
            let rel_y = f32::from(position.y - fit.origin.y) * scale;
            if !dock && t.emulation.enabled && t.emulation.width > 0 && t.emulation.height > 0 {
                let fit_w = (f32::from(fit.size.width) * scale).max(1.0);
                let fit_h = (f32::from(fit.size.height) * scale).max(1.0);
                let ew = t.emulation.width as f32 * scale;
                let eh = t.emulation.height as f32 * scale;
                WinPoint {
                    x: (rel_x * ew / fit_w).round() as i32,
                    y: (rel_y * eh / fit_h).round() as i32,
                }
            } else {
                WinPoint {
                    x: rel_x.round() as i32,
                    y: rel_y.round() as i32,
                }
            }
        };
        if dock {
            if let Some(d) = &t.dock {
                return d
                    .controller
                    .send_mouse_input(kind, virtual_keys, mouse_data, local_pt)
                    .is_ok();
            }
            return false;
        }
        let ok = t
            .controller
            .send_mouse_input(kind, virtual_keys, mouse_data, local_pt)
            .is_ok();
        if ok && t.inspecting && (kind == webview2_com::MOUSE_WHEEL || kind == webview2_com::MOUSE_HORIZONTAL_WHEEL) {
            // Refresh Design Mode overlay geometry after native smooth scroll!
            let tab_rc = tab.clone();
            drop(t);
            schedule_inspect_refresh(tab_rc);
        }
        ok
    })
}

pub(super) fn wheel_scroll_units() -> (f32, f32) {
    // GPUI applies the user's separate horizontal and vertical preferences.
    // Undo each once when converting back to Win32 WHEEL_DELTA units.
    let read = |setting| {
        let mut value = 3_u32;
        unsafe {
            SystemParametersInfoW(setting, 0, (&mut value as *mut u32).cast(), 0);
        }
        if value == 0 || value == u32::MAX { 3.0 } else { value as f32 }
    };
    (read(SPI_GETWHEELSCROLLCHARS), read(SPI_GETWHEELSCROLLLINES))
}

pub(super) fn focus_surface(key: &str, dock: bool) {
    HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return;
        };
        let Some(tab) = host.tabs.get(key) else {
            return;
        };
        let t = tab.borrow();
        if dock {
            if let Some(d) = &t.dock
                && d.visible
            {
                let _ = d.controller.move_focus(MOVE_FOCUS_PROGRAMMATIC);
            }
        } else if t.visible && !t.inspecting {
            let _ = t.controller.move_focus(MOVE_FOCUS_PROGRAMMATIC);
        }
    });
}

pub(super) fn return_focus_to_host(hwnd: isize) {
    if hwnd == 0 {
        return;
    }
    unsafe {
        let host = hwnd as HWND;
        let current = GetFocus();
        if !current.is_null() && current != host && IsChild(host, current) != 0 {
            let _ = SetFocus(host);
        }
    }
}

fn set_visibility_ui(key: &str, visible: bool) {
    HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            return;
        };
        if let Some(tab) = host.tabs.get(key).cloned() {
            let mut t = tab.borrow_mut();
            let eff_visible = visible && t.error.is_none();
            if t.visible != eff_visible {
                t.visible = eff_visible;
                let _ = t.controller.set_is_visible(eff_visible);
                let _ = t.surface.set_visible(eff_visible);
            }
            if !visible {
                return_focus_to_host(t.hwnd);
            }
            let dock_open = t.session.dock.open.load(Relaxed);
            if let Some(d) = t.dock.as_mut() {
                let dock_vis = visible && dock_open;
                if d.visible != dock_vis {
                    d.visible = dock_vis;
                    let _ = d.controller.set_is_visible(dock_vis);
                    let _ = d.surface.set_visible(dock_vis);
                }
            }
            drop(t);
            host.recount_visible();
        }
    });
}

fn close_session_ui(key: &str) {
    HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            return;
        };
        host.pending_layouts.remove(&(key.to_owned(), false));
        host.pending_layouts.remove(&(key.to_owned(), true));
        for map in [&mut host.queues, &mut host.dock_queues] {
            if let Some(mut q) = map.remove(key) {
                while let Some(item) = q.items.pop_front() {
                    let _ = item.reply.try_send(Err("the browser preview closed".to_owned()));
                }
            }
        }
        host.popups.retain(|_, p| {
            if p.opener_key == key {
                p.args.set_handled(true);
                p.deferral.complete();
                false
            } else {
                true
            }
        });
        if let Some(tab) = host.tabs.remove(key) {
            let mut t = tab.borrow_mut();
            if t.visible || t.dock.as_ref().is_some_and(|dock| dock.visible) {
                return_focus_to_host(t.hwnd);
            }
            if let Some(d) = t.dock.take() {
                let _ = d.controller.close();
            }
            if let Some((_, deferral)) = t.dialog.take() {
                deferral.complete();
            }
            let _ = t.controller.close();
            drop(t);
            host.recount_visible();
        }
    });
}

fn shutdown_ui() {
    HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(mut host) = borrow.take() else {
            return;
        };
        for map in [&mut host.queues, &mut host.dock_queues] {
            for (_, mut q) in map.drain() {
                while let Some(item) = q.items.pop_front() {
                    let _ = item.reply.try_send(Err("WebView2 host closed".to_owned()));
                }
            }
        }
        for (_, popup) in host.popups.drain() {
            popup.args.set_handled(true);
            popup.deferral.complete();
        }
        for (_, tab) in host.tabs.drain() {
            let mut t = tab.borrow_mut();
            if let Some(d) = t.dock.take() {
                let _ = d.controller.close();
            }
            let _ = t.controller.close();
        }
        VISIBLE_SURFACE_COUNT.store(0, Relaxed);
    });
}

async fn capture_visible_ui() -> Vec<CapturedSurface> {
    let targets: Vec<(WebView2, (i32, i32, i32, i32), (i32, i32, i32, i32))> = HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for tab in host.tabs.values() {
            let t = tab.borrow();
            if t.visible
                && let Some(l) = t.last_layout
            {
                let fit = (
                    l.fit_phys[0] as i32,
                    l.fit_phys[1] as i32,
                    l.fit_phys[2] as i32,
                    l.fit_phys[3] as i32,
                );
                let clip = (
                    l.clip_phys[0] as i32,
                    l.clip_phys[1] as i32,
                    l.clip_phys[2] as i32,
                    l.clip_phys[3] as i32,
                );
                out.push((t.webview.clone(), fit, clip));
            }
            if let Some(d) = &t.dock
                && d.visible
                && let Some(l) = d.last_layout
            {
                let fit = (
                    l.fit_phys[0] as i32,
                    l.fit_phys[1] as i32,
                    l.fit_phys[2] as i32,
                    l.fit_phys[3] as i32,
                );
                let clip = (
                    l.clip_phys[0] as i32,
                    l.clip_phys[1] as i32,
                    l.clip_phys[2] as i32,
                    l.clip_phys[3] as i32,
                );
                out.push((d.webview.clone(), fit, clip));
            }
        }
        out
    });
    let mut results = Vec::with_capacity(targets.len());
    for (wv, fit_phys, clip_phys) in targets {
        let (tx, rx) = async_channel::bounded(1);
        if wv
            .capture_preview_png(move |res| {
                let _ = tx.try_send(res);
            })
            .is_ok()
            && let Ok(Ok(png)) = rx.recv().await
            && !png.is_empty()
        {
            results.push(CapturedSurface {
                fit_phys,
                clip_phys,
                png,
            });
        }
    }
    results
}

// ---------------------------------------------------------------------------
// Environment & Tab Construction
// ---------------------------------------------------------------------------

async fn ensure_environment() -> Result<WebView2Environment, String> {
    enum Action {
        Ready(WebView2Environment),
        Wait(async_channel::Receiver<Result<WebView2Environment, String>>),
        Create(PathBuf, async_channel::Receiver<Result<WebView2Environment, String>>),
    }
    let action = HOST.with(|slot| -> Result<Action, String> {
        let mut borrow = slot.borrow_mut();
        let host = borrow.as_mut().ok_or("WebView2 host not initialized")?;
        host.load_saved();
        if let Some(env) = &host.env {
            return Ok(Action::Ready(env.clone()));
        }
        let (tx, rx) = async_channel::bounded(1);
        host.env_waiters.push(tx);
        if host.env_creating {
            Ok(Action::Wait(rx))
        } else {
            host.env_creating = true;
            let udf = host.profile_dir.join("webview2");
            let _ = std::fs::create_dir_all(&udf);
            Ok(Action::Create(udf, rx))
        }
    })?;
    match action {
        Action::Ready(env) => Ok(env),
        Action::Wait(rx) => rx
            .recv()
            .await
            .map_err(|_| "WebView2 environment creation cancelled".to_owned())?,
        Action::Create(udf, rx) => {
            if let Err(err) = webview2_com::create_environment(&udf, move |res| {
                HOST.with(|slot| {
                    let mut borrow = slot.borrow_mut();
                    let Some(host) = borrow.as_mut() else {
                        return;
                    };
                    host.env_creating = false;
                    if let Ok(env) = &res {
                        host.env = Some(env.clone());
                    }
                    for waiter in host.env_waiters.drain(..) {
                        let _ = waiter.try_send(res.clone());
                    }
                });
            }) {
                HOST.with(|slot| {
                    if let Some(host) = slot.borrow_mut().as_mut() {
                        host.env_creating = false;
                        for waiter in host.env_waiters.drain(..) {
                            let _ = waiter.try_send(Err(err.clone()));
                        }
                    }
                });
                return Err(err);
            }
            rx.recv()
                .await
                .map_err(|_| "WebView2 environment creation cancelled".to_owned())?
        }
    }
}

async fn create_composition_controller(
    env: &WebView2Environment,
    hwnd: isize,
) -> Result<WebView2CompositionController, String> {
    let (tx, rx) = async_channel::bounded(1);
    env.create_composition_controller(hwnd, move |res| {
        let _ = tx.try_send(res);
    })?;
    rx.recv()
        .await
        .map_err(|_| "WebView2 controller creation cancelled".to_owned())?
}

async fn ensure_tab(
    session: &Arc<Session>,
    initial_url: Option<&str>,
    local_only: bool,
) -> Result<Rc<RefCell<WebViewTab>>, String> {
    if let Some(existing) = HOST.with(|s| {
        s.borrow()
            .as_ref()
            .and_then(|h| h.tabs.get(&session.key).cloned())
    }) {
        if local_only {
            existing.borrow_mut().local_only = true;
        }
        return Ok(existing);
    }

    let env = ensure_environment().await?;
    let (hwnd, pending_layout, saved_url) = HOST.with(|slot| -> Result<_, String> {
        let borrow = slot.borrow();
        let host = borrow.as_ref().ok_or("WebView2 host closed")?;
        let layout = host.pending_layouts.get(&(session.key.clone(), false)).copied();
        let hwnd = layout.map(|l| l.hwnd).unwrap_or(host.default_hwnd);
        let saved = host.saved_urls.get(&session.key).cloned();
        Ok((hwnd, layout, saved))
    })?;
    if hwnd == 0 {
        return Err("No native host window for WebView2".into());
    }

    let controller = create_composition_controller(&env, hwnd).await?;
    let webview = controller.core_webview2()?;
    let surface = gpui_windows::CompositionSurface::new(hwnd)
        .ok_or_else(|| "DirectComposition surface unavailable".to_owned())?;
    controller.set_root_visual_target(surface.visual_ptr())?;
    controller.set_bounds_mode(BOUNDS_MODE_USE_RAW_PIXELS);
    controller.set_should_detect_monitor_scale_changes(false);
    let init_scale = pending_layout
        .map(|l| l.scale)
        .or_else(|| session.viewport.lock().unwrap().map(|v| v.scale))
        .unwrap_or(1.0);
    controller.set_rasterization_scale(init_scale as f64);
    controller.set_default_background_color(CoreWebView2Color {
        a: 255,
        r: 255,
        g: 255,
        b: 255,
    });
    if let Ok(settings) = webview.settings() {
        settings.set_is_status_bar_enabled(false);
        // Page dialogs go to the Browser's own UI and agents, never a native modal.
        settings.set_are_default_script_dialogs_enabled(false);
        settings.set_are_default_context_menus_enabled(true);
        settings.set_are_devtools_enabled(true);
        settings.set_is_zoom_control_enabled(true);
        settings.set_is_built_in_error_page_enabled(false);
    }

    let init_vp = pending_layout
        .map(|l| l.viewport)
        .or_else(|| *session.viewport.lock().unwrap())
        .unwrap_or(Viewport {
            width: 1000,
            height: 700,
            scale: init_scale,
        });

    // A terminal can open its page before this tab has ever been painted.
    // Give scripts and screenshots a real viewport without attaching a visual.
    if pending_layout.is_none() {
        let _ = controller.set_bounds(WinRect {
            left: 0,
            top: 0,
            right: (init_vp.width as f32 * init_scale) as i32,
            bottom: (init_vp.height as f32 * init_scale) as i32,
        });
    }

    let tab = Rc::new(RefCell::new(WebViewTab {
        session: session.clone(),
        key: session.key.clone(),
        hwnd,
        controller: controller.clone(),
        webview: webview.clone(),
        surface,
        visible: false,
        last_layout: None,
        loading: false,
        error: None,
        policy_error: None,
        requested: None,
        local_only,
        document_epoch: 1,
        last_state_json: String::new(),
        nav_waiters: Vec::new(),
        viewport: init_vp,
        emulation: EmulationConfig::default(),
        scheme: "system",
        inspecting: false,
        space_held: false,
        selection_namespace: format!("wv{}", NEXT_UUID.fetch_add(1, Relaxed)),
        world_context_id: None,
        world_ready: false,
        inspector_epoch: 0,
        annotation_revision: 0,
        pointer: Default::default(),
        hover_additive: false,
        hover_key: String::new(),
        annotation_key: String::new(),
        anchor_key: String::new(),
        managed_annotations: false,
        selected: Vec::new(),
        pins: Vec::new(),
        draft_number: 1,
        region_evidence: HashMap::new(),
        console: VecDeque::with_capacity(MAX_RECORDS),
        network: VecDeque::with_capacity(MAX_RECORDS),
        network_by_id: HashMap::new(),
        cdp_receivers: Vec::new(),
        popup_gesture: None,
        touching: false,
        dock: None,
        dialog: None,
    }));

    wire_tab_events(&tab);

    // Register in HOST (check if another concurrent request beat us).
    let already = HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let host = borrow.as_mut()?;
        if let Some(existing) = host.tabs.get(&session.key).cloned() {
            return Some(existing);
        }
        if let Some(layout) = host.pending_layouts.get(&(session.key.clone(), false)).copied() {
            apply_tab_layout(&mut tab.borrow_mut(), layout);
        }
        host.tabs.insert(session.key.clone(), tab.clone());
        host.recount_visible();
        None
    });
    if let Some(existing) = already {
        let _ = controller.close();
        return Ok(existing);
    }

    // Enable Runtime & Network CDP domains for console/network logs.
    let _ = cdp_call(&webview, "Runtime.enable", &json!({})).await;
    let _ = cdp_call(&webview, "Network.enable", &json!({})).await;
    let _ = cdp_call(&webview, "Runtime.addBinding", &json!({
        "name": "__kavexScroll", "executionContextName": "kavex-browser-picker"
    })).await;

    // Wake GPUI Surface so it punches its DirectComposition cutout now that WebView2 is ready!
    let _ = session.frames.0.try_send(FrameUpdate::Redraw);

    // Navigate to initial or persisted URL if provided.
    let target = initial_url
        .map(str::to_owned)
        .or(saved_url)
        .filter(|u| !u.is_empty() && u != "about:blank");
    if let Some(url) = target {
        let _ = navigate_tab(&tab, &url).await;
    } else {
        publish_state(&tab);
    }

    Ok(tab)
}

fn wire_tab_events(tab: &Rc<RefCell<WebViewTab>>) {
    let (controller, webview, session, hwnd) = {
        let t = tab.borrow();
        (t.controller.clone(), t.webview.clone(), t.session.clone(), t.hwnd)
    };

    // 1. Cursor changes -> native GPUI CursorStyle
    {
        let session = session.clone();
        let _ = controller.add_cursor_changed(move |cursor_id| {
            let code = map_system_cursor_id(cursor_id);
            if session.native_cursor.swap(code, Relaxed) != code {
                let _ = session.frames.0.try_send(FrameUpdate::Redraw);
            }
        });
    }

    // 2. Accelerator keys -> intercept Kavex shortcuts, let Edge handle typing & Ctrl+C/X/V natively!
    {
        let weak = Rc::downgrade(tab);
        let _ = controller.add_accelerator_key_pressed(move |ev| {
            let Some(tab) = weak.upgrade() else { return };
            handle_accelerator(&tab, false, hwnd, ev);
        });
    }

    // 3. NavigationStarting -> synchronous loopback guard + loading state
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_navigation_starting(move |ev| {
            let Some(tab) = weak.upgrade() else { return };
            let uri = ev.uri();
            let mut t = tab.borrow_mut();
            if t.local_only && !local_address(&uri) && uri != "about:blank" {
                ev.set_cancel(true);
                t.policy_error = Some(LOCAL_ERROR.to_owned());
                t.error = Some(LOCAL_ERROR.to_owned());
                t.loading = false;
                let waiters = std::mem::take(&mut t.nav_waiters);
                drop(t);
                for w in waiters {
                    let _ = w.try_send(());
                }
                publish_state(&tab);
                return;
            }
            // Before the page commits, however the navigation started; redirects come here too.
            use_scheme(&mut t, &uri);
            reset_document_locked(&mut t);
            t.loading = true;
            t.requested = Some(uri);
            t.error = None;
            t.policy_error = None;
            drop(t);
            publish_state(&tab);
        });
    }

    // 4. DOMContentLoaded -> mark non-loading & unblock navigate waiter quickly!
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_dom_content_loaded(move || {
            let Some(tab) = weak.upgrade() else { return };
            let waiters = {
                let mut t = tab.borrow_mut();
                t.loading = false;
                std::mem::take(&mut t.nav_waiters)
            };
            for w in waiters {
                let _ = w.try_send(());
            }
            publish_state(&tab);
        });
    }

    // 5. NavigationCompleted -> error reporting & persistence
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_navigation_completed(move |ev| {
            let Some(tab) = weak.upgrade() else { return };
            let success = ev.is_success();
            let err_status = ev.web_error_status();
            let (url, key, waiters, had_error) = {
                let mut t = tab.borrow_mut();
                t.loading = false;
                if !success && err_status != 14 {
                    // 14 == COREWEBVIEW2_WEB_ERROR_STATUS_OPERATION_CANCELED
                    t.error = Some(
                        t.policy_error
                            .clone()
                            .unwrap_or_else(|| web_error_message(err_status).to_owned()),
                    );
                } else if success {
                    t.error = None;
                }
                let url = tab_url_locked(&t);
                // A cancelled load or a download leaves the old page its own scheme.
                use_scheme(&mut t, &url);
                let had_error = t.error.is_some();
                if had_error && t.visible {
                    t.visible = false;
                    let _ = t.controller.set_is_visible(false);
                    let _ = t.surface.set_visible(false);
                } else if !had_error && t.session.shown.load(Relaxed) && !t.visible {
                    t.visible = true;
                    let _ = t.controller.set_is_visible(true);
                    let _ = t.surface.set_visible(true);
                }
                let waiters = std::mem::take(&mut t.nav_waiters);
                (url, t.key.clone(), waiters, had_error)
            };
            if !had_error && (url == "about:blank" || url.starts_with("http://") || url.starts_with("https://")) {
                HOST.with(|s| {
                    if let Some(h) = s.borrow_mut().as_mut() {
                        h.save_url(&key, &url);
                        h.recount_visible();
                    }
                });
            }
            for w in waiters {
                let _ = w.try_send(());
            }
            publish_state(&tab);
            let _ = tab.borrow().session.frames.0.try_send(FrameUpdate::Redraw);
        });
    }

    // 6. SourceChanged / HistoryChanged / DocumentTitleChanged
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_source_changed(move || {
            let Some(tab) = weak.upgrade() else { return };
            let (key, url, waiters) = {
                let mut t = tab.borrow_mut();
                let url = tab_url_locked(&t);
                // Same-document fragment/history navigations emit SourceChanged without DOMContentLoaded.
                let same_doc = t.requested.as_deref().is_some_and(|req| req == url);
                let waiters = if same_doc && !t.nav_waiters.is_empty() {
                    t.loading = false;
                    std::mem::take(&mut t.nav_waiters)
                } else {
                    Vec::new()
                };
                (t.key.clone(), url, waiters)
            };
            if url == "about:blank" || url.starts_with("http://") || url.starts_with("https://") {
                HOST.with(|s| {
                    if let Some(h) = s.borrow_mut().as_mut() {
                        h.save_url(&key, &url);
                    }
                });
            }
            for w in waiters {
                let _ = w.try_send(());
            }
            publish_state(&tab);
        });
    }
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_history_changed(move || {
            if let Some(tab) = weak.upgrade() {
                publish_state(&tab);
            }
        });
    }
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_document_title_changed(move || {
            if let Some(tab) = weak.upgrade() {
                publish_state(&tab);
            }
        });
    }

    // 7. ProcessFailed
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_process_failed(move |_kind| {
            let Some(tab) = weak.upgrade() else { return };
            {
                let mut t = tab.borrow_mut();
                t.loading = false;
                t.error = Some("This browser page crashed. Restart it to continue.".to_owned());
                t.visible = false;
                let _ = t.controller.set_is_visible(false);
                let _ = t.surface.set_visible(false);
                if let Some((_, deferral)) = t.dialog.take() {
                    deferral.complete();
                    t.session.event("dialog", Value::Null);
                }
            }
            HOST.with(|s| {
                if let Some(h) = s.borrow().as_ref() {
                    h.recount_visible();
                }
            });
            publish_state(&tab);
        });
    }

    // Page dialogs wait on a deferral until the person or an agent answers.
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_script_dialog_opening(move |ev| {
            let Some(tab) = weak.upgrade() else { return };
            let mut t = tab.borrow_mut();
            // Returning without a deferral or Accept dismisses: a second dialog while one waits.
            if t.dialog.is_some() {
                return;
            }
            let Some(deferral) = ev.deferral() else { return };
            let kind = ev.kind();
            let dialog = json!({
                "kind": kind, "message": ev.message(), "url": tab_url_locked(&t),
                "defaultText": (kind == "prompt").then(|| ev.default_text()),
            });
            t.dialog = Some((ev, deferral));
            let session = t.session.clone();
            drop(t);
            session.event("dialog", dialog);
        });
    }

    // 8. NewWindowRequested -> Kavex popup/adopt protocol
    {
        let weak = Rc::downgrade(tab);
        let _ = webview.add_new_window_requested(move |ev| {
            let Some(tab) = weak.upgrade() else {
                ev.set_handled(true);
                return;
            };
            let uri = ev.uri();
            let user_init = ev.is_user_initiated();
            let mut t = tab.borrow_mut();
            let gesture = t.popup_gesture.take();
            let allowed_gesture = user_init
                || gesture.is_some_and(|(deadline, _)| Instant::now() <= deadline);
            let activate = gesture.map(|(_, a)| a).unwrap_or(true);
            let ok_url = uri == "about:blank" || normalize_url(&uri).is_ok();
            if t.local_only || !t.visible || !allowed_gesture || !ok_url {
                ev.set_handled(true);
                return;
            }
            let Some(deferral) = ev.deferral() else {
                ev.set_handled(true);
                return;
            };
            let token = format!("popup-{}", NEXT_UUID.fetch_add(1, Relaxed));
            let opener_key = t.key.clone();
            let session = t.session.clone();
            drop(t);
            HOST.with(|slot| {
                if let Some(host) = slot.borrow_mut().as_mut() {
                    // Reap stale popups first.
                    let now = Instant::now();
                    host.popups.retain(|_, p| {
                        if now.duration_since(p.created) > POPUP_TIMEOUT {
                            p.args.set_handled(true);
                            p.deferral.complete();
                            false
                        } else {
                            true
                        }
                    });
                    host.popups.insert(
                        token.clone(),
                        PendingPopup {
                            opener_key,
                            uri,
                            args: ev,
                            deferral,
                            created: now,
                        },
                    );
                }
            });
            session.event("popup", json!({ "token": token, "activate": activate }));
        });
    }

    // 9. DownloadStarting -> the person's Downloads folder, without Edge's download flyout
    {
        let session = session.clone();
        let _ = webview.add_download_starting(move |ev| {
            ev.set_handled(true);
            let Some(operation) = ev.operation() else { return };
            let suggested = ev.result_file_path();
            let name = suggested.rsplit(['\\', '/']).next().unwrap_or_default();
            let url = operation.uri();
            let Some(path) = super::downloads::target(name, &url) else {
                ev.set_cancel(true);
                return;
            };
            if ev.set_result_file_path(&path.to_string_lossy()).is_err() {
                super::downloads::release(&path);
                ev.set_cancel(true);
                return;
            }
            let native = format!("wv2:{}", NEXT_UUID.fetch_add(1, Relaxed));
            let total = u64::try_from(operation.total_bytes()).ok();
            super::downloads::begin(Some(&session), native.clone(), path, &url, total);
            let progress = native.clone();
            let _ = operation.on_bytes_received(move |op| {
                let received = u64::try_from(op.bytes_received()).unwrap_or(0);
                super::downloads::progress(&progress, received, u64::try_from(op.total_bytes()).ok());
            });
            let _ = operation.on_state_changed(move |op| match op.state() {
                webview2_com::DOWNLOAD_STATE_COMPLETED => super::downloads::finish(&native, Ok(())),
                webview2_com::DOWNLOAD_STATE_INTERRUPTED => {
                    super::downloads::finish(&native, Err(interrupted(op.interrupt_reason()).into()));
                }
                _ => {}
            });
        });
    }

    // 10. CDP Console & Network event receivers
    let mut receivers = Vec::new();
    {
        let weak = Rc::downgrade(tab);
        if let Ok((recv, _)) = webview.on_cdp_event("Runtime.bindingCalled", move |raw, _| {
            let Some(tab) = weak.upgrade() else { return };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { return };
            let active = {
                let t = tab.borrow();
                t.inspecting && t.visible && v["name"] == "__kavexScroll"
                    && v["executionContextId"].as_i64() == t.world_context_id
            };
            if active { schedule_inspect_refresh(tab); }
        }) {
            receivers.push(recv);
        }
    }
    {
        let weak = Rc::downgrade(tab);
        if let Ok((recv, _)) = webview.on_cdp_event("Runtime.consoleAPICalled", move |raw, _| {
            let Some(tab) = weak.upgrade() else { return };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { return };
            let kind = v["type"].as_str().unwrap_or("log").to_owned();
            let text = v["args"]
                .as_array()
                .map(|args| {
                    args.iter()
                        .map(|a| {
                            if let Some(s) = a["value"].as_str() {
                                s.to_owned()
                            } else if !a["value"].is_null() {
                                a["value"].to_string()
                            } else if let Some(d) = a["description"].as_str() {
                                d.to_owned()
                            } else {
                                a["type"].as_str().unwrap_or("").to_owned()
                            }
                        })
                        .collect::<Vec<_>>()
                        .join(" ")
                })
                .unwrap_or_default();
            let entry = json!({
                "type": kind,
                "text": text.chars().take(1000).collect::<String>(),
                "at": now_ms(),
            });
            let mut t = tab.borrow_mut();
            if t.console.len() >= MAX_RECORDS {
                t.console.pop_front();
            }
            t.console.push_back(entry);
        }) {
            receivers.push(recv);
        }
    }
    {
        let weak = Rc::downgrade(tab);
        if let Ok((recv, _)) = webview.on_cdp_event("Runtime.exceptionThrown", move |raw, _| {
            let Some(tab) = weak.upgrade() else { return };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { return };
            let details = &v["exceptionDetails"];
            let text = details["exception"]["description"]
                .as_str()
                .or_else(|| details["text"].as_str())
                .unwrap_or("Uncaught exception");
            let entry = json!({
                "type": "pageerror",
                "text": text.chars().take(1000).collect::<String>(),
                "at": now_ms(),
            });
            let mut t = tab.borrow_mut();
            if t.console.len() >= MAX_RECORDS {
                t.console.pop_front();
            }
            t.console.push_back(entry);
        }) {
            receivers.push(recv);
        }
    }
    {
        let weak = Rc::downgrade(tab);
        if let Ok((recv, _)) = webview.on_cdp_event("Network.requestWillBeSent", move |raw, _| {
            let Some(tab) = weak.upgrade() else { return };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { return };
            let req_id = v["requestId"].as_str().unwrap_or("").to_owned();
            let entry = json!({
                "url": v["request"]["url"].as_str().unwrap_or("").chars().take(1000).collect::<String>(),
                "method": v["request"]["method"].as_str().unwrap_or("GET"),
                "type": v["type"].as_str().unwrap_or("other").to_lowercase(),
                "status": Value::Null,
                "error": Value::Null,
                "at": now_ms(),
            });
            let mut t = tab.borrow_mut();
            if t.network.len() >= MAX_RECORDS {
                t.network.pop_front();
                t.network_by_id.clear();
            }
            let idx = t.network.len();
            t.network.push_back(entry);
            if !req_id.is_empty() {
                t.network_by_id.insert(req_id, idx);
            }
        }) {
            receivers.push(recv);
        }
    }
    {
        let weak = Rc::downgrade(tab);
        if let Ok((recv, _)) = webview.on_cdp_event("Network.responseReceived", move |raw, _| {
            let Some(tab) = weak.upgrade() else { return };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { return };
            let Some(req_id) = v["requestId"].as_str() else { return };
            let status = v["response"]["status"].as_i64();
            let mut t = tab.borrow_mut();
            if let Some(&idx) = t.network_by_id.get(req_id)
                && let Some(item) = t.network.get_mut(idx)
            {
                item["status"] = json!(status);
            }
        }) {
            receivers.push(recv);
        }
    }
    {
        let weak = Rc::downgrade(tab);
        if let Ok((recv, _)) = webview.on_cdp_event("Network.loadingFailed", move |raw, _| {
            let Some(tab) = weak.upgrade() else { return };
            let Ok(v) = serde_json::from_str::<Value>(&raw) else { return };
            let Some(req_id) = v["requestId"].as_str() else { return };
            let err = v["errorText"].as_str().unwrap_or("failed");
            let mut t = tab.borrow_mut();
            if let Some(&idx) = t.network_by_id.get(req_id)
                && let Some(item) = t.network.get_mut(idx)
            {
                item["error"] = json!(err.chars().take(200).collect::<String>());
            }
        }) {
            receivers.push(recv);
        }
    }
    tab.borrow_mut().cdp_receivers = receivers;
}

// WebView2 owns the keyboard after a click. Match the Browser surface's
// commands here too, leaving clipboard, AltGr and page shortcuts to Chromium.
/// COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON, in the person's words.
fn interrupted(reason: i32) -> &'static str {
    match reason {
        3 => "Not enough disk space",
        12..=16 => "Network error",
        26 | 27 => "Canceled",
        _ => "Download failed",
    }
}

fn browser_shortcut(vk: u32, ctrl: bool, shift: bool, alt: bool, dock: bool) -> Option<&'static str> {
    if alt { return None }
    match (u8::try_from(vk).ok()?, ctrl, shift, dock) {
        (0x7B, false, false, _) | (b'I', true, true, _) => Some("devtools"),
        (b'D', true, true, false) => Some("design"),
        (b'L', true, false, false) => Some("l"),
        (b'R', true, false, false) => Some("r"),
        (b'R', true, true, false) => Some("hard-reload"),
        (b'F', true, false, false) => Some("find"),
        (0xBB | 0x6B, true, _, false) => Some("zoom-in"),
        (0xBD | 0x6D, true, false, false) => Some("zoom-out"),
        (0x30 | 0x60, true, false, false) => Some("zoom-reset"),
        (b'T', true, false, false) => Some("t"),
        (b'W', true, false, false) => Some("w"),
        (0xDB, true, false, false) => Some("back"),
        (0xDD, true, false, false) => Some("forward"),
        _ => None,
    }
}

fn handle_accelerator(tab: &Rc<RefCell<WebViewTab>>, dock: bool, hwnd: isize, ev: AcceleratorKeyEvent) {
    let kind = ev.kind();
    let is_down = kind == KEY_EVENT_KEY_DOWN || kind == KEY_EVENT_SYSTEM_KEY_DOWN;
    let is_up = kind == KEY_EVENT_KEY_UP || kind == KEY_EVENT_SYSTEM_KEY_UP;
    if !is_down && !is_up {
        return;
    }
    let vk = ev.virtual_key();
    let lparam = ev.lparam();
    let ctrl = unsafe { GetKeyState(0x11) < 0 }; // VK_CONTROL
    let shift = unsafe { GetKeyState(0x10) < 0 }; // VK_SHIFT
    let alt = unsafe { GetKeyState(0x12) < 0 }; // VK_MENU

    if let Some(key) = browser_shortcut(vk, ctrl, shift, alt, dock) {
        ev.set_handled(true);
        // Bit 30 is set on autorepeat. Holding Ctrl+W must not close the next tab; held zoom keys repeat.
        if is_down && (lparam & (1 << 30) == 0 || key.starts_with("zoom")) {
            if matches!(key, "l" | "design" | "t" | "w" | "find") {
                return_focus_to_host(hwnd);
            }
            tab.borrow().session.event("shortcut", json!({ "key": key }));
        }
        return;
    }
    if !dock {
        // Escape in Design Mode / region selection
        if !ctrl && !shift && !alt && vk == 0x1B {
            let t = tab.borrow();
            if t.inspecting || t.session.region.load(Relaxed) {
                ev.set_handled(true);
                if is_down {
                    return_focus_to_host(hwnd);
                    t.session.event("escape", json!({}));
                }
                return;
            }
        }
    }

    // Forward Kavex global shortcuts (Command Palette, pane/tab/space navigation, zoom, F2) to GPUI!
    // Never intercept Ctrl+C / Ctrl+X / Ctrl+V / Ctrl+Shift+V / Ctrl+A / Ctrl+Z / Ctrl+Y / Ctrl+F / normal typing.
    let forward_to_gpui = is_kavex_global_shortcut(vk, ctrl, shift, alt);
    if forward_to_gpui {
        ev.set_handled(true);
        if is_down {
            // Reclaim focus on navigation/palette shortcuts so GPUI inputs immediately accept typing.
            if (ctrl && shift && matches!(vk, 0x50 | 0x4B | 0x4E | 0x54 | 0x4F | 0x45 | 0x57 | 0x58))
                || (alt && (matches!(vk, 0x31..=0x39 | 0x48 | 0x4A | 0x4B | 0x4C | 0x25..=0x28 | 0xDB | 0xDD)))
                || (ctrl && matches!(vk, 0x09 | 0x31..=0x39 | 0x21 | 0x22 | 0xBC))
                || vk == 0x71
            {
                return_focus_to_host(hwnd);
            }
        }
        let msg = match kind {
            KEY_EVENT_KEY_DOWN => WM_KEYDOWN,
            KEY_EVENT_KEY_UP => WM_KEYUP,
            KEY_EVENT_SYSTEM_KEY_DOWN => WM_SYSKEYDOWN,
            KEY_EVENT_SYSTEM_KEY_UP => WM_SYSKEYUP,
            _ => return,
        };
        unsafe {
            let _ = PostMessageW(hwnd as HWND, msg, vk as usize, lparam as isize);
        }
    }
}

pub(crate) fn is_kavex_global_shortcut(vk: u32, ctrl: bool, shift: bool, alt: bool) -> bool {
    // Alt + 1..9, H/J/K/L, arrows, [, ], Alt+Shift+G/H/J/K/L
    if alt && !ctrl {
        return matches!(
            vk,
            0x31..=0x39 | 0x47 | 0x48 | 0x4A | 0x4B | 0x4C | 0x25..=0x28 | 0xDB | 0xDD
        );
    }
    // F2 / Shift+F2 (tab/space rename)
    if !ctrl && !alt && vk == 0x71 {
        return true;
    }
    if ctrl && !alt && !shift {
        // Ctrl+1..9, Ctrl+Tab, Ctrl+PageUp/PageDown, Ctrl+=/-/0, Ctrl+,
        return matches!(vk, 0x31..=0x39 | 0x09 | 0x21 | 0x22 | 0xBB | 0xBD | 0x30 | 0xBC);
    }
    if ctrl && shift && !alt {
        // Ctrl+Shift+P/B/N/T/K/O/E/W/X/Z/L/G/J/Tab/PageUp/PageDown/?
        // Explicitly EXCLUDES C (copy), V (paste), X (wait: Ctrl+Shift+X is pane.close, Ctrl+X is cut)
        return matches!(
            vk,
            0x50 | 0x42 | 0x4E | 0x54 | 0x4B | 0x4F | 0x45 | 0x57 | 0x58 | 0x5A | 0x4C | 0x47
                | 0x4A | 0x09 | 0x21 | 0x22 | 0xBF
        );
    }
    false
}

fn reset_document_locked(t: &mut WebViewTab) {
    t.document_epoch += 1;
    t.world_context_id = None;
    t.world_ready = false;
    t.inspector_epoch += 1;
    t.annotation_revision += 1;
    t.hover_key.clear();
    t.annotation_key.clear();
    t.anchor_key.clear();
    t.selected.clear();
    t.pins.clear();
    t.region_evidence.clear();
    t.pointer = Default::default();
}

fn tab_url_locked(t: &WebViewTab) -> String {
    let src = t.webview.source();
    if src.is_empty() || src.starts_with("chrome-error:") || src.starts_with("edge-error:") {
        t.requested.clone().unwrap_or_else(|| "about:blank".to_owned())
    } else {
        src
    }
}

fn tab_state_locked(t: &WebViewTab) -> Value {
    let url = tab_url_locked(t);
    let title = if t.error.is_some() && (url == "about:blank" || t.webview.source().starts_with("chrome-error:")) {
        String::new()
    } else {
        t.webview.document_title()
    };
    json!({
        "url": url,
        "title": title,
        "loading": t.loading,
        "canBack": t.webview.can_go_back(),
        "canForward": t.webview.can_go_forward(),
        "error": t.error,
        "inspecting": t.inspecting,
    })
}

fn publish_state(tab: &Rc<RefCell<WebViewTab>>) -> Value {
    let (state, session, changed) = {
        let mut t = tab.borrow_mut();
        let state = tab_state_locked(&t);
        let serialized = state.to_string();
        let changed = t.last_state_json != serialized;
        if changed {
            t.last_state_json = serialized;
        }
        (state, t.session.clone(), changed)
    };
    if changed {
        session.event("state", state.clone());
    }
    state
}

// ---------------------------------------------------------------------------
// CDP & Page Helpers
// ---------------------------------------------------------------------------

/// Sets the color scheme chosen for the host of `url`. A chosen scheme is sent for every load,
/// as a new page process can start without it.
/// ICoreWebView2Profile::PreferredColorScheme would change every tab in the shared profile;
/// the media override is this tab's alone.
fn use_scheme(tab: &mut WebViewTab, url: &str) {
    let scheme = tab.session.scheme_for(url);
    if scheme != "system" || tab.scheme != scheme {
        tab.scheme = scheme;
        let _ = tab.webview.call_cdp("Emulation.setEmulatedMedia", &scheme_media(scheme).to_string(), |_| {});
    }
}

async fn cdp_call(wv: &WebView2, method: &str, params: &Value) -> Result<Value, String> {
    let (tx, rx) = async_channel::bounded(1);
    let params_str = serde_json::to_string(params).unwrap_or_else(|_| "{}".to_owned());
    wv.call_cdp(method, &params_str, move |res| {
        let _ = tx.try_send(res);
    })?;
    let raw = rx
        .recv()
        .await
        .map_err(|_| format!("CDP {method} cancelled"))??;
    if raw.is_empty() {
        Ok(json!({}))
    } else {
        serde_json::from_str(&raw).map_err(|e| format!("Invalid CDP JSON for {method}: {e}"))
    }
}

/// Also returns when the page opens a dialog, which holds the load.
async fn wait_nav_or_timeout(session: &Session, rx: async_channel::Receiver<()>, timeout: Duration) {
    let deadline = Instant::now() + timeout;
    loop {
        if rx.try_recv().is_ok() || session.dialog.lock().unwrap().is_object() {
            return;
        }
        let now = Instant::now();
        if now >= deadline {
            return;
        }
        let step = (deadline - now).min(Duration::from_millis(25));
        smol_sleep(step).await;
    }
}

async fn smol_sleep(dur: Duration) {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        std::thread::sleep(dur);
        let _ = tx.try_send(());
    });
    let _ = rx.recv().await;
}

async fn navigate_tab(tab: &Rc<RefCell<WebViewTab>>, url: &str) -> Result<Value, String> {
    let (wv, session, rx, same_doc_hash) = {
        let mut t = tab.borrow_mut();
        let cur = tab_url_locked(&t);
        let base_cur = cur.split('#').next().unwrap_or("");
        let base_new = url.split('#').next().unwrap_or("");
        let same_doc_hash = t.error.is_none()
            && !base_cur.is_empty()
            && base_cur == base_new
            && cur != url;
        t.loading = !same_doc_hash;
        t.error = None;
        t.policy_error = None;
        t.requested = Some(url.to_owned());
        let (tx, rx) = async_channel::bounded(1);
        t.nav_waiters.push(tx);
        (t.webview.clone(), t.session.clone(), rx, same_doc_hash)
    };
    publish_state(tab);
    if let Err(err) = wv.navigate(url) {
        let mut t = tab.borrow_mut();
        t.loading = false;
        t.error = Some(err);
        t.nav_waiters.clear();
        drop(t);
        return Ok(publish_state(tab));
    }
    let timeout = if same_doc_hash {
        Duration::from_millis(150)
    } else {
        NAV_TIMEOUT
    };
    wait_nav_or_timeout(&session, rx, timeout).await;
    {
        let mut t = tab.borrow_mut();
        t.loading = false;
        t.nav_waiters.clear();
    }
    Ok(publish_state(tab))
}

async fn read_page(
    tab: &Rc<RefCell<WebViewTab>>,
    point: Value,
    action: Value,
    direction: Value,
    entries: Value,
    object_group: Option<&str>,
) -> Result<Value, String> {
    let (wv, doc_epoch, namespace, emulated) = {
        let t = tab.borrow();
        (
            t.webview.clone(),
            t.document_epoch,
            t.selection_namespace.clone(),
            t.emulation.enabled,
        )
    };
    for attempt in 0..2 {
        let (cached_ctx, world_ready) = {
            let t = tab.borrow();
            (t.world_context_id, t.world_ready)
        };
        let ctx_id = if let Some(id) = cached_ctx {
            id
        } else {
            let tree = cdp_call(&wv, "Page.getFrameTree", &json!({})).await?;
            let frame_id = tree["frameTree"]["frame"]["id"]
                .as_str()
                .ok_or("Missing main frame id")?;
            let world = cdp_call(
                &wv,
                "Page.createIsolatedWorld",
                &json!({ "frameId": frame_id, "worldName": "kavex-browser-picker" }),
            )
            .await?;
            let id = world["executionContextId"]
                .as_i64()
                .ok_or("Missing isolated world executionContextId")?;
            let mut t = tab.borrow_mut();
            if t.document_epoch != doc_epoch {
                return Ok(Value::Null);
            }
            t.world_context_id = Some(id);
            id
        };
        let func_decl = if world_ready {
            if object_group.is_some() {
                "function(a){return globalThis.__kavexReadPage(a)}".to_owned()
            } else {
                "function(a){return globalThis.__kavexReadPage?globalThis.__kavexReadPage(a):{__reinstall:true}}".to_owned()
            }
        } else {
            format!("function(a){{return (globalThis.__kavexReadPage={READ_PAGE_JS})(a)}}")
        };
        let mut cdp_params = json!({
            "functionDeclaration": func_decl,
            "executionContextId": ctx_id,
            "arguments": [{
                "value": {
                    "point": point,
                    "action": action,
                    "direction": direction,
                    "entries": entries,
                    "styleFields": STYLE_FIELDS,
                    "documentEpoch": doc_epoch,
                    "namespace": namespace,
                    "emulated": emulated,
                }
            }],
            "returnByValue": object_group.is_none(),
        });
        if let Some(group) = object_group {
            cdp_params["objectGroup"] = json!(group);
        }
        match cdp_call(&wv, "Runtime.callFunctionOn", &cdp_params).await {
            Ok(resp) => {
                if !resp["exceptionDetails"].is_null() {
                    if world_ready {
                        tab.borrow_mut().world_ready = false;
                        continue;
                    }
                    return Err("Could not read the browser document.".into());
                }
                let mut t = tab.borrow_mut();
                t.world_ready = true;
                if t.document_epoch != doc_epoch {
                    return Ok(Value::Null);
                }
                drop(t);
                if object_group.is_some() {
                    return Ok(resp["result"].clone());
                }
                let val = resp["result"]["value"].clone();
                if val["__reinstall"] == true {
                    tab.borrow_mut().world_ready = false;
                    continue;
                }
                if val["documentChanged"] == true {
                    reset_document_locked(&mut tab.borrow_mut());
                    return Ok(Value::Null);
                }
                return Ok(val);
            }
            Err(err) => {
                let mut t = tab.borrow_mut();
                t.world_context_id = None;
                t.world_ready = false;
                if t.document_epoch != doc_epoch {
                    return Ok(Value::Null);
                }
                drop(t);
                if attempt == 0 {
                    continue;
                }
                return Err(err);
            }
        }
    }
    Ok(Value::Null)
}

async fn read_framework(tab: &Rc<RefCell<WebViewTab>>, target: &Value) -> Option<Value> {
    if !target["element"]["framework"].is_null() {
        return Some(target["element"]["framework"].clone());
    }
    let id = target["id"].as_str()?;
    let wv = tab.borrow().webview.clone();
    let group = format!("kavex-picker-{id}");
    let result = async {
        let isolated = read_page(
            tab,
            Value::Null,
            json!("node"),
            Value::Null,
            json!({ "selectionId": id }),
            Some(&group),
        )
        .await
        .ok()?;
        let obj_id = isolated["objectId"].as_str()?;
        let desc = cdp_call(&wv, "DOM.describeNode", &json!({ "objectId": obj_id }))
            .await
            .ok()?;
        let backend_id = desc["node"]["backendNodeId"].as_i64()?;
        let resolved = cdp_call(
            &wv,
            "DOM.resolveNode",
            &json!({ "backendNodeId": backend_id, "objectGroup": group }),
        )
        .await
        .ok()?;
        let page_obj_id = resolved["object"]["objectId"].as_str()?;
        let props = cdp_call(
            &wv,
            "Runtime.getProperties",
            &json!({ "objectId": page_obj_id, "ownProperties": true, "generatePreview": false }),
        )
        .await
        .ok()?;
        let fiber_id = props["result"]
            .as_array()?
            .iter()
            .find(|p| p["name"].as_str().is_some_and(|n| n.starts_with("__reactFiber$")))?
            ["value"]["objectId"]
            .as_str()?;
        let fiber_props = cdp_call(
            &wv,
            "Runtime.getProperties",
            &json!({ "objectId": fiber_id, "ownProperties": true, "generatePreview": false }),
        )
        .await
        .ok()?;
        let entries = fiber_props["result"].as_array()?;
        let is_fiber = entries
            .iter()
            .any(|p| p["name"] == "tag" && p["value"]["type"] == "number");
        if !is_fiber {
            return None;
        }
        let mut framework = json!({ "name": "React" });
        if let Some(src_id) = entries
            .iter()
            .find(|p| p["name"] == "_debugSource")
            .and_then(|p| p["value"]["objectId"].as_str())
            && let Ok(src_props) = cdp_call(
                &wv,
                "Runtime.getProperties",
                &json!({ "objectId": src_id, "ownProperties": true, "generatePreview": false }),
            )
            .await
            && let Some(arr) = src_props["result"].as_array()
        {
            let find_val = |k: &str| arr.iter().find(|p| p["name"] == k).map(|p| &p["value"]["value"]);
            if let Some(file) = find_val("fileName").and_then(Value::as_str)
                && !file.trim().is_empty()
            {
                let mut src = json!({ "fileName": file.chars().take(320).collect::<String>() });
                if let Some(line) = find_val("lineNumber").and_then(Value::as_i64).filter(|&n| n > 0) {
                    src["lineNumber"] = json!(line);
                }
                if let Some(col) = find_val("columnNumber").and_then(Value::as_i64).filter(|&n| n > 0) {
                    src["columnNumber"] = json!(col);
                }
                framework["source"] = src;
            }
        }
        Some(framework)
    }
    .await;
    let _ = cdp_call(&wv, "Runtime.releaseObjectGroup", &json!({ "objectGroup": group })).await;
    result
}

async fn capture_preview_png_async(wv: &WebView2) -> Result<Vec<u8>, String> {
    let (tx, rx) = async_channel::bounded(1);
    wv.capture_preview_png(move |res| {
        let _ = tx.try_send(res);
    })?;
    let bytes = rx
        .recv()
        .await
        .map_err(|_| "CapturePreview cancelled".to_owned())??;
    if bytes.is_empty() {
        return Err("CapturePreview returned empty PNG".into());
    }
    Ok(bytes)
}

async fn capture_screenshot(
    tab: &Rc<RefCell<WebViewTab>>,
    rect: Option<Value>,
    remember_region: bool,
    pre_captured: Option<async_channel::Receiver<Result<Vec<u8>, String>>>,
) -> Result<Value, String> {
    let (wv, vp, inspecting, visible, doc_epoch, xray, evidence_dir) = {
        let t = tab.borrow();
        let dir = HOST.with(|s| {
            s.borrow()
                .as_ref()
                .map(|h| h.evidence_dir.clone())
                .unwrap_or_else(|| crate::mods::app_dir().join("browser").join("evidence"))
        });
        (
            t.webview.clone(),
            t.viewport,
            t.inspecting,
            t.visible,
            t.document_epoch,
            t.emulation.enabled && t.emulation.xray,
            dir,
        )
    };
    let clip = match rect.as_ref() {
        Some(r) => Some(origin_rect(r, vp)?),
        None => None,
    };
    let rkey = if remember_region && inspecting && visible {
        rect.as_ref().and_then(rect_key)
    } else {
        None
    };
    let origin = if rkey.is_some() {
        read_page(tab, Value::Null, json!("scroll"), Value::Null, Value::Null, None)
            .await
            .ok()
    } else {
        None
    };

    // Never pass `clip` to CDP `Page.captureScreenshot` on a live CompositionController:
    // Chromium temporarily shrinks the live renderer viewport to the clip rect, blanking
    // the rest of the DirectComposition visual to solid white for 150-400ms.
    // Instead capture straight from the live GPU compositor via CapturePreview (zero flash)
    // and crop the requested CSS rectangle off the UI thread.
    let full_png = if let Some(rx) = pre_captured
        && !xray
        && let Ok(Ok(bytes)) = rx.recv().await
        && !bytes.is_empty()
    {
        bytes
    } else {
        if xray {
            let _ = read_page(
                tab,
                Value::Null,
                json!("device-outline"),
                Value::Null,
                json!("suspend"),
                None,
            )
            .await;
            if visible {
                let _ = cdp_call(
                    &wv,
                    "Runtime.evaluate",
                    &json!({
                        "expression": "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))",
                        "awaitPromise": true,
                    }),
                )
                .await;
            }
        }
        let captured = if visible {
            match capture_preview_png_async(&wv).await {
                Ok(bytes) => Ok(bytes),
                Err(_) => {
                    cdp_call(&wv, "Page.captureScreenshot", &json!({ "format": "png" }))
                        .await
                        .and_then(|resp| {
                            let b64 = resp["data"]
                                .as_str()
                                .ok_or_else(|| "Page.captureScreenshot returned no image data".to_owned())?;
                            base64::engine::general_purpose::STANDARD
                                .decode(b64)
                                .map_err(|e| format!("Invalid screenshot base64: {e}"))
                        })
                }
            }
        } else {
            cdp_call(&wv, "Page.captureScreenshot", &json!({ "format": "png" }))
                .await
                .and_then(|resp| {
                    let b64 = resp["data"]
                        .as_str()
                        .ok_or_else(|| "Page.captureScreenshot returned no image data".to_owned())?;
                    base64::engine::general_purpose::STANDARD
                        .decode(b64)
                        .map_err(|e| format!("Invalid screenshot base64: {e}"))
                })
        };
        if xray && tab.borrow().document_epoch == doc_epoch {
            let _ = read_page(
                tab,
                Value::Null,
                json!("device-outline"),
                Value::Null,
                json!("on"),
                None,
            )
            .await;
        }
        captured?
    };

    let file_name = format!(
        "shot-{}-{}.png",
        std::process::id(),
        NEXT_UUID.fetch_add(1, Relaxed)
    );
    let (path, width, height) = crop_and_save_png(full_png, vp, clip, false, evidence_dir, file_name).await?;
    if let (Some(key), Some(origin)) = (rkey, origin) {
        let mut t = tab.borrow_mut();
        if t.document_epoch == doc_epoch {
            t.region_evidence.insert(key, origin);
        }
    }
    Ok(json!({
        "path": path.to_string_lossy(),
        "width": width,
        "height": height,
        "mimeType": "image/png",
    }))
}

async fn refresh_geometry(tab: &Rc<RefCell<WebViewTab>>, force: bool) {
    let (rev, epoch, doc, vp, active, entries) = {
        let t = tab.borrow();
        let active = t.visible && t.inspecting && (!t.selected.is_empty() || !t.pins.is_empty());
        (
            t.annotation_revision,
            t.inspector_epoch,
            t.document_epoch,
            t.viewport,
            active,
            super::native_common::annotation_entries(&t.pins, &t.selected, &t.region_evidence),
        )
    };
    let geometry = if active {
        read_page(tab, Value::Null, json!("geometry"), Value::Null, entries.clone(), None)
            .await
            .unwrap_or(Value::Null)
    } else {
        json!({ "selected": [], "pins": [] })
    };
    if geometry.is_null() {
        return;
    }
    let (session, send_ann, send_anchor) = {
        let mut t = tab.borrow_mut();
        if t.annotation_revision != rev
            || t.document_epoch != doc
            || t.viewport.width != vp.width
            || t.viewport.height != vp.height
        {
            return;
        }
        let url = tab_url_locked(&t);
        let data = json!({
            "selected": geometry["selected"],
            "pins": geometry["pins"],
            "url": url,
            "viewport": { "width": vp.width, "height": vp.height },
            "nextNumber": t.draft_number,
        });
        let key = data.to_string();
        let send_ann = if force || (key != t.annotation_key && (active || !t.annotation_key.is_empty())) {
            t.annotation_key = if active { key } else { String::new() };
            Some(data)
        } else {
            None
        };
        let mut send_anchor = None;
        if active && t.inspector_epoch == epoch && t.annotation_revision == rev {
            if let Some(anchor) = geometry.get("anchor") {
                let anchor_data = json!({
                    "kind": "anchor",
                    "element": anchor["element"],
                    "label": anchor["label"],
                    "id": anchor["id"],
                    "viewport": { "width": vp.width, "height": vp.height },
                });
                let akey = anchor_data.to_string();
                if akey != t.anchor_key {
                    t.anchor_key = akey;
                    send_anchor = Some(anchor_data);
                }
            }
        }
        (t.session.clone(), send_ann, send_anchor)
    };
    if let Some(ann) = send_ann {
        session.event("annotations", ann);
    }
    if let Some(anc) = send_anchor {
        session.event("selection", anc);
    }
}

fn schedule_inspect_refresh(tab: Rc<RefCell<WebViewTab>>) {
    let Some(tx) = UI_TX.lock().unwrap().clone() else {
        return;
    };
    let session = tab.borrow().session.clone();
    let (rtx, _) = async_channel::bounded(1);
    let _ = tx.try_send(UiMsg::Request {
        session,
        method: "__refreshGeometry".to_owned(),
        params: Value::Null,
        reply: rtx,
    });
}

async fn hover_inspect(tab: &Rc<RefCell<WebViewTab>>, action: &str, direction: Value) {
    let (point, epoch, vp) = {
        let t = tab.borrow();
        let additive = t.hover_additive;
        let Some((x, y)) = t.pointer.point else {
            return;
        };
        if !t.selected.is_empty() && !t.managed_annotations && !additive {
            return;
        }
        ((x, y, additive), t.inspector_epoch, t.viewport)
    };
    let target = read_page(
        tab,
        json!({ "x": point.0, "y": point.1 }),
        json!(action),
        direction,
        Value::Null,
        None,
    )
    .await
    .unwrap_or(Value::Null);
    let (session, event) = {
        let mut t = tab.borrow_mut();
        if t.inspector_epoch != epoch || t.pointer.point.is_none() {
            return;
        }
        let data = if target.is_object() {
            let mut obj = target;
            obj["kind"] = json!("hover");
            obj["viewport"] = json!({ "width": vp.width, "height": vp.height });
            obj["additive"] = json!(point.2);
            obj
        } else {
            json!({ "kind": "leave" })
        };
        let key = data.to_string();
        if key == t.hover_key {
            return;
        }
        t.hover_key = key;
        (t.session.clone(), data)
    };
    session.event("selection", event);
}

async fn pick_element(
    tab: &Rc<RefCell<WebViewTab>>,
    x: f64,
    y: f64,
    current: bool,
    modifiers: Value,
) -> Result<Value, String> {
    let additive = modifiers["shift"] == true || modifiers["alt"] == true;
    let (select, keep_selection, epoch) = {
        let mut t = tab.borrow_mut();
        let keep = !t.selected.is_empty() && !additive && !(modifiers.is_object() && t.managed_annotations);
        let select = t.inspecting && !keep;
        t.inspector_epoch += 1;
        (select, keep, t.inspector_epoch)
    };
    let action = if !select {
        "evidence"
    } else if current {
        "pick-current"
    } else {
        "pick"
    };
    let mut target = read_page(
        tab,
        json!({ "x": x, "y": y }),
        json!(action),
        Value::Null,
        Value::Null,
        None,
    )
    .await?;
    if !target.is_object() || tab.borrow().inspector_epoch != epoch {
        if !target.is_object() {
            let clear_hover = {
                let mut t = tab.borrow_mut();
                if t.inspector_epoch == epoch && t.inspecting && t.selected.is_empty() && !t.hover_key.is_empty() {
                    t.pointer = Default::default();
                    t.hover_key.clear();
                    Some(t.session.clone())
                } else {
                    None
                }
            };
            if let Some(session) = clear_hover {
                session.event("selection", json!({ "kind": "leave" }));
            }
        }
        return Ok(json!({ "kind": "pick", "element": Value::Null, "screenshot": Value::Null }));
    }
    // Kick off CapturePreview on Edge's GPU compositor immediately so it runs in parallel
    // with `read_framework`'s renderer CDP round-trips.
    let pre_captured = {
        let t = tab.borrow();
        if t.visible && !(t.emulation.enabled && t.emulation.xray) {
            let (tx, rx) = async_channel::bounded(1);
            if t.webview
                .capture_preview_png(move |res| {
                    let _ = tx.try_send(res);
                })
                .is_ok()
            {
                Some(rx)
            } else {
                None
            }
        } else {
            None
        }
    };
    let framework = read_framework(tab, &target).await;
    let screenshot = capture_screenshot(
        tab,
        Some(target["element"]["rect"].clone()),
        false,
        pre_captured,
    )
    .await
    .ok();
    if let Some(fw) = framework {
        target["element"]["framework"] = fw;
    }
    let (vp, url, session) = {
        let mut t = tab.borrow_mut();
        if t.inspector_epoch != epoch {
            return Ok(json!({ "kind": "pick", "element": Value::Null, "screenshot": Value::Null }));
        }
        let vp = t.viewport;
        let url = tab_url_locked(&t);
        if select {
            let item = json!({
                "selector": target["element"]["selector"],
                "selectionId": target["id"],
            });
            if additive {
                t.selected.push(item);
                if t.selected.len() > MAX_ANNOTATIONS {
                    let excess = t.selected.len() - MAX_ANNOTATIONS;
                    t.selected.drain(..excess);
                }
            } else {
                t.selected = vec![item];
            }
            t.annotation_revision += 1;
            t.pointer = Default::default();
            t.hover_key.clear();
        }
        (vp, url, t.session.clone())
    };
    let mut result = target;
    result["kind"] = json!("pick");
    result["viewport"] = json!({ "width": vp.width, "height": vp.height });
    result["screenshot"] = screenshot.unwrap_or(Value::Null);
    result["additive"] = json!(additive);
    result["modifiers"] = modifiers;
    result["url"] = json!(url);
    if !keep_selection {
        session.event("selection", result.clone());
    }
    Ok(result)
}

// ---------------------------------------------------------------------------
// Synthetic CDP Input & Clipboard Fallback
// ---------------------------------------------------------------------------

async fn cdp_clipboard(wv: &WebView2, action: &str, text: &str) -> Result<Value, String> {
    if action == "selectAll" {
        let res = cdp_call(
            wv,
            "Runtime.evaluate",
            &json!({ "expression": SELECT_ALL_JS, "returnByValue": true }),
        )
        .await;
        if res.ok().and_then(|v| v["result"]["value"].as_bool()) != Some(true) {
            let _ = cdp_call(
                wv,
                "Input.dispatchKeyEvent",
                &json!({
                    "type": "rawKeyDown",
                    "key": "a",
                    "code": "KeyA",
                    "modifiers": 2,
                    "windowsVirtualKeyCode": 65,
                    "commands": ["selectAll"],
                }),
            )
            .await;
            let _ = cdp_call(
                wv,
                "Input.dispatchKeyEvent",
                &json!({
                    "type": "keyUp",
                    "key": "a",
                    "code": "KeyA",
                    "modifiers": 2,
                    "windowsVirtualKeyCode": 65,
                }),
            )
            .await;
        }
        return Ok(json!({ "ok": true }));
    }
    if action == "paste" {
        if text.is_empty() {
            return Ok(json!({ "text": "" }));
        }
        let js = format!(
            "(() => {{\
            const pasted = {};\
            let doc = document, el = doc.activeElement;\
            while (el) {{\
              if (el.shadowRoot?.activeElement) {{ el = el.shadowRoot.activeElement; continue; }}\
              if (el.tagName === 'IFRAME') {{ try {{ if (el.contentDocument?.activeElement) {{ doc = el.contentDocument; el = doc.activeElement; continue; }} }} catch {{}} }}\
              break;\
            }}\
            const target = el || doc.body || doc.documentElement;\
            if (!target) return false;\
            let prevented = false;\
            try {{\
              const dt = new DataTransfer();\
              dt.setData('text/plain', pasted);\
              const ev = new ClipboardEvent('paste', {{ bubbles: true, cancelable: true, clipboardData: dt }});\
              prevented = !target.dispatchEvent(ev);\
            }} catch {{}}\
            if (prevented) return true;\
            try {{ if (doc.execCommand('insertText', false, pasted)) return true; }} catch {{}}\
            if (target && ('value' in target) && typeof target.selectionStart === 'number' && !target.readOnly && !target.disabled) {{\
              target.setRangeText(pasted, target.selectionStart, target.selectionEnd, 'end');\
              target.dispatchEvent(new Event('input', {{ bubbles: true }}));\
              return true;\
            }}\
            return false;\
            }})()",
            serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_owned())
        );
        let res = cdp_call(
            wv,
            "Runtime.evaluate",
            &json!({ "expression": js, "returnByValue": true }),
        )
        .await;
        if res.ok().and_then(|v| v["result"]["value"].as_bool()) != Some(true) {
            let _ = cdp_call(wv, "Input.insertText", &json!({ "text": text })).await;
        }
        return Ok(json!({ "text": text }));
    }
    let js = format!(
        "(() => {{\
        const mode = {};\
        let doc = document, win = window, el = doc.activeElement;\
        while (el) {{\
          if (el.shadowRoot?.activeElement) {{ el = el.shadowRoot.activeElement; continue; }}\
          if (el.tagName === 'IFRAME') {{ try {{ if (el.contentDocument?.activeElement) {{ doc = el.contentDocument; win = el.contentWindow || win; el = doc.activeElement; continue; }} }} catch {{}} }}\
          break;\
        }}\
        const isCtl = n => n && (n.tagName === 'TEXTAREA' || (n.tagName === 'INPUT' && typeof n.selectionStart === 'number'));\
        let fallback = '';\
        if (isCtl(el)) {{\
          const s = el.selectionStart ?? 0, e = el.selectionEnd ?? 0;\
          if (e > s) fallback = String(el.value ?? '').slice(s, e);\
        }}\
        if (!fallback) {{\
          const root = el?.getRootNode?.();\
          fallback = (typeof root?.getSelection === 'function' ? root.getSelection()?.toString() : '') || win.getSelection?.()?.toString() || '';\
        }}\
        let captured = null;\
        const listener = ev => {{\
          const orig = ev.clipboardData?.setData?.bind(ev.clipboardData);\
          if (orig) ev.clipboardData.setData = (t, v) => {{ if (t === 'text/plain' || t === 'text') captured = String(v ?? ''); return orig(t, v); }};\
        }};\
        doc.addEventListener(mode, listener, true);\
        try {{ doc.execCommand(mode); }} catch {{}} finally {{ doc.removeEventListener(mode, listener, true); }}\
        if (captured !== null) return captured;\
        if (mode === 'cut' && fallback && isCtl(el) && !el.readOnly && !el.disabled) {{\
          const s = el.selectionStart ?? 0, e = el.selectionEnd ?? 0;\
          if (e > s && String(el.value ?? '').slice(s, e) === fallback) {{\
            el.setRangeText('', s, e, 'start');\
            el.dispatchEvent(new Event('input', {{ bubbles: true }}));\
          }}\
        }}\
        return fallback;\
        }})()",
        serde_json::to_string(action).unwrap_or_else(|_| "\"copy\"".to_owned())
    );
    let resp = cdp_call(
        wv,
        "Runtime.evaluate",
        &json!({ "expression": js, "returnByValue": true }),
    )
    .await?;
    let copied = resp["result"]["value"].as_str().unwrap_or("").to_owned();
    Ok(json!({ "text": copied }))
}

// The composition controller normally owns keyboard focus. When GPUI
// forwards a shortcut instead, CDP needs both key and code for canvas apps.
fn map_cdp_key(raw: &str) -> (String, String, i32) {
    let (vk, _) = super::native_common::chromium_virtual_key(raw);
    let key = match vk {
        0x08 => "Backspace",
        0x09 => "Tab",
        0x0D => "Enter",
        0x1B => "Escape",
        0x20 => " ",
        0x21 => "PageUp",
        0x22 => "PageDown",
        0x23 => "End",
        0x24 => "Home",
        0x25 => "ArrowLeft",
        0x26 => "ArrowUp",
        0x27 => "ArrowRight",
        0x28 => "ArrowDown",
        0x2D => "Insert",
        0x2E => "Delete",
        0x70..=0x7B => return (raw.to_ascii_uppercase(), raw.to_ascii_uppercase(), vk),
        _ => raw,
    };
    let code = match vk {
        0 => "",
        0x20 => "Space",
        0x30..=0x39 => return (key.to_owned(), format!("Digit{}", vk - 0x30), vk),
        0x41..=0x5A => return (key.to_owned(), format!("Key{}", vk as u8 as char), vk),
        0xBA => "Semicolon",
        0xBB => "Equal",
        0xBC => "Comma",
        0xBD => "Minus",
        0xBE => "Period",
        0xBF => "Slash",
        0xC0 => "Backquote",
        0xDB => "BracketLeft",
        0xDC => "Backslash",
        0xDD => "BracketRight",
        0xDE => "Quote",
        _ => key,
    };
    (key.to_owned(), code.to_owned(), vk)
}

async fn cdp_dispatch_key(wv: &WebView2, params: &Value) -> Result<Value, String> {
    let kind = params["kind"].as_str().unwrap_or("press");
    let raw_key = params["key"].as_str().ok_or("Missing key")?;
    let mods = cdp_modifier_mask(params.get("modifiers"));
    let (key_str, mapped_code, vk) = map_cdp_key(raw_key);
    let text = params["text"].as_str().map(str::to_owned).or_else(|| {
        if key_str == "Enter" {
            Some("\r".to_owned())
        } else if raw_key.len() == 1 && (mods & 6) == 0 {
            Some(raw_key.to_owned())
        } else {
            None
        }
    });
    let mut down = json!({
        "type": if text.is_some() { "keyDown" } else { "rawKeyDown" },
        "key": key_str,
        "modifiers": mods,
        "windowsVirtualKeyCode": vk,
    });
    if params["repeat"] == true {
        down["autoRepeat"] = json!(true);
    }
    if !mapped_code.is_empty() {
        down["code"] = json!(mapped_code);
    }
    if let Some(t) = &text {
        down["text"] = json!(t);
    }
    // Chromium CDP requires explicit Blink editing commands on rawKeyDown for
    // Ctrl+A / Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z to run inside inputs.
    if (mods & 5) == 0 && (mods & 2) != 0 {
        let shift = (mods & 8) != 0;
        let cmd = match (shift, vk) {
            (false, 65) => Some("selectAll"),
            (false, 90) => Some("undo"),
            (true, 90) | (false, 89) => Some("redo"),
            _ => None,
        };
        if let Some(c) = cmd {
            down["commands"] = json!([c]);
        }
    }
    let mut up = json!({
        "type": "keyUp",
        "key": key_str,
        "modifiers": mods,
        "windowsVirtualKeyCode": vk,
    });
    if !mapped_code.is_empty() {
        up["code"] = json!(mapped_code);
    }
    match kind {
        "down" => {
            let _ = cdp_call(wv, "Input.dispatchKeyEvent", &down).await;
        }
        "up" => {
            let _ = cdp_call(wv, "Input.dispatchKeyEvent", &up).await;
        }
        _ => {
            let _ = cdp_call(wv, "Input.dispatchKeyEvent", &down).await;
            let _ = cdp_call(wv, "Input.dispatchKeyEvent", &up).await;
        }
    }
    Ok(Value::Null)
}

async fn cdp_dispatch_pointer(tab: &Rc<RefCell<WebViewTab>>, params: &Value) -> Result<Value, String> {
    let kind = params["kind"].as_str().unwrap_or("");
    let x = params["x"].as_f64().unwrap_or(0.0);
    let y = params["y"].as_f64().unwrap_or(0.0);
    let button = params["button"].as_str().unwrap_or("left");
    let mods = cdp_modifier_mask(params.get("modifiers"));
    if kind == "clear" {
        let mut t = tab.borrow_mut();
        t.selected.clear();
        t.pointer = Default::default();
        t.hover_key.clear();
        let session = t.session.clone();
        drop(t);
        session.event("selection", json!({ "kind": "clear" }));
        return Ok(Value::Null);
    }
    if kind == "leave" {
        let mut t = tab.borrow_mut();
        t.inspector_epoch += 1;
        t.pointer = Default::default();
        if !t.hover_key.is_empty() {
            t.hover_key.clear();
            let session = t.session.clone();
            drop(t);
            session.event("selection", json!({ "kind": "leave" }));
        }
        return Ok(Value::Null);
    }

    // Design Mode hover / pick interception
    let (inspecting, space_held) = {
        let t = tab.borrow();
        (t.inspecting, t.space_held)
    };
    if inspecting && !space_held && kind != "wheel" {
        let pick_mods = json!({
            "shift": (mods & 8) != 0,
            "alt": (mods & 1) != 0,
            "control": (mods & 2) != 0,
            "meta": (mods & 4) != 0,
        });
        let additive = (mods & 9) != 0;
        match kind {
            "move" => {
                {
                    let mut t = tab.borrow_mut();
                    if !t.pointer.moved(x, y) {
                        return Ok(Value::Null);
                    }
                    t.inspector_epoch += 1;
                    t.hover_additive = additive;
                }
                hover_inspect(tab, "hover", Value::Null).await;
            }
            "down" if button == "left" => {
                tab.borrow_mut().pointer.down(x, y, pick_mods);
            }
            "click" | "up" if button == "left" => {
                let (px, py, mods) = if kind == "click" {
                    (x, y, pick_mods)
                } else if let Some(press) = tab.borrow_mut().pointer.up(x, y) {
                    press
                } else {
                    return Ok(Value::Null);
                };
                let walked = {
                    let t = tab.borrow();
                    t.pointer.walked && t.pointer.point == Some((px, py))
                };
                return pick_element(tab, px, py, walked, mods).await;
            }
            _ => {}
        }
        return Ok(Value::Null);
    }

    let (wv, touch) = {
        let t = tab.borrow();
        (t.webview.clone(), t.emulation.enabled && t.emulation.touch)
    };
    if touch && button == "left" && kind != "wheel" {
        if matches!(kind, "click" | "down") {
            tab.borrow_mut().touching = true;
            let _ = cdp_call(
                &wv,
                "Input.dispatchTouchEvent",
                &json!({ "type": "touchStart", "touchPoints": [{ "x": x, "y": y }], "modifiers": mods }),
            )
            .await;
        }
        if kind == "move" && tab.borrow().touching {
            let _ = cdp_call(
                &wv,
                "Input.dispatchTouchEvent",
                &json!({ "type": "touchMove", "touchPoints": [{ "x": x, "y": y }], "modifiers": mods }),
            )
            .await;
        }
        if matches!(kind, "up" | "click") && tab.borrow().touching {
            tab.borrow_mut().touching = false;
            let _ = cdp_call(
                &wv,
                "Input.dispatchTouchEvent",
                &json!({ "type": "touchEnd", "touchPoints": [], "modifiers": mods }),
            )
            .await;
        }
        return Ok(Value::Null);
    }

    match kind {
        "move" => {
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mouseMoved", "x": x, "y": y, "modifiers": mods }),
            )
            .await;
        }
        "down" => {
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "clickCount": 1, "modifiers": mods }),
            )
            .await;
        }
        "up" => {
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "clickCount": 1, "modifiers": mods }),
            )
            .await;
        }
        "click" => {
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mouseMoved", "x": x, "y": y, "modifiers": mods }),
            )
            .await;
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mousePressed", "x": x, "y": y, "button": button, "clickCount": 1, "modifiers": mods }),
            )
            .await;
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mouseReleased", "x": x, "y": y, "button": button, "clickCount": 1, "modifiers": mods }),
            )
            .await;
        }
        "wheel" => {
            let dx = params["deltaX"].as_f64().unwrap_or(0.0);
            let dy = params["deltaY"].as_f64().unwrap_or(0.0);
            let _ = cdp_call(
                &wv,
                "Input.dispatchMouseEvent",
                &json!({ "type": "mouseWheel", "x": x, "y": y, "deltaX": dx, "deltaY": dy, "modifiers": mods }),
            )
            .await;
            if inspecting {
                refresh_geometry(tab, false).await;
            }
        }
        _ => {}
    }
    Ok(Value::Null)
}

// ---------------------------------------------------------------------------
// Docked DevTools (Native WebView2 panel + Pop-out to Full Edge DevTools)
// ---------------------------------------------------------------------------

const DOCK_HTML: &str = r#"<!doctype html>
<html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#18181b;color:#e4e4e7;font:12px/1.45 'Segoe UI',system-ui,sans-serif;display:flex;flex-direction:column;height:100vh;overflow:hidden}
.bar{display:flex;align-items:center;gap:6px;padding:6px 8px;background:#27272a;border-bottom:1px solid #3f3f46;flex-shrink:0}
.tab{background:transparent;border:none;color:#a1a1aa;padding:4px 10px;border-radius:5px;cursor:pointer;font-size:12px}
.tab.active{background:#3f3f46;color:#fafafa;font-weight:600}
.spacer{flex:1}
.btn{background:#3f3f46;border:1px solid #52525b;color:#fafafa;padding:4px 10px;border-radius:5px;cursor:pointer;font-size:11px}
.btn:hover{background:#52525b}
.panel{flex:1;overflow:auto;padding:8px;font-family:Consolas,'Cascadia Code',monospace;font-size:12px;display:none;white-space:pre-wrap;word-break:break-word}
.panel.active{display:flex;flex-direction:column}
#log{flex:1;overflow:auto}
.row{padding:3px 4px;border-bottom:1px solid #27272a}
.row.error,.row.pageerror{color:#f87171}
.row.warning{color:#fbbf24}
.repl{display:flex;gap:6px;padding-top:6px;border-top:1px solid #3f3f46;margin-top:6px}
.repl input{flex:1;background:#09090b;color:#fafafa;border:1px solid #3f3f46;border-radius:4px;padding:5px 8px;font:12px Consolas,monospace;outline:none}
.repl input:focus{border-color:#818cf8}
</style></head><body>
<div class="bar">
  <button class="tab active" data-t="console">Console</button>
  <button class="tab" data-t="network">Network</button>
  <button class="tab" data-t="dom">Elements</button>
  <span class="spacer"></span>
  <button class="btn" id="refresh">Refresh</button>
  <button class="btn" id="popout">Full Edge DevTools</button>
</div>
<div class="panel active" id="p-console">
  <div id="log"></div>
  <div class="repl"><input id="expr" placeholder="Evaluate JS expression in page (Enter)..." autocomplete="off"></div>
</div>
<div class="panel" id="p-network"><div id="net"></div></div>
<div class="panel" id="p-dom"><pre id="dom"></pre></div>
<script>
const post = msg => window.chrome?.webview?.postMessage(JSON.stringify(msg));
let active = 'console';
document.querySelectorAll('.tab').forEach(b => b.onclick = () => {
  active = b.dataset.t;
  document.querySelectorAll('.tab').forEach(x => x.classList.toggle('active', x === b));
  document.querySelectorAll('.panel').forEach(p => p.classList.toggle('active', p.id === 'p-' + active));
  post({ kind: 'refresh', tab: active });
});
document.getElementById('refresh').onclick = () => post({ kind: 'refresh', tab: active });
document.getElementById('popout').onclick = () => post({ kind: 'popout' });
const expr = document.getElementById('expr');
expr.addEventListener('keydown', e => {
  if (e.key === 'Enter' && expr.value.trim()) {
    const code = expr.value;
    expr.value = '';
    post({ kind: 'eval', code });
  }
});
window.chrome?.webview?.addEventListener('message', ev => {
  const m = JSON.parse(ev.data);
  if (m.kind === 'console') {
    const log = document.getElementById('log');
    log.innerHTML = '';
    for (const item of m.items || []) {
      const d = document.createElement('div');
      d.className = 'row ' + (item.type || 'log');
      d.textContent = '[' + (item.type || 'log') + '] ' + (item.text || '');
      log.appendChild(d);
    }
    log.scrollTop = log.scrollHeight;
  } else if (m.kind === 'network') {
    const net = document.getElementById('net');
    net.innerHTML = '';
    for (const item of m.items || []) {
      const d = document.createElement('div');
      d.className = 'row';
      d.textContent = (item.method || 'GET') + ' ' + (item.status ?? item.error ?? '...') + ' ' + (item.url || '');
      net.appendChild(d);
    }
  } else if (m.kind === 'dom') {
    document.getElementById('dom').textContent = m.html || '';
  }
});
post({ kind: 'refresh', tab: 'console' });
</script></body></html>"#;

async fn open_dock(tab: &Rc<RefCell<WebViewTab>>) -> Result<Value, String> {
    let (already_open, key, url, hwnd) = {
        let t = tab.borrow();
        (t.dock.is_some(), t.key.clone(), tab_url_locked(&t), t.hwnd)
    };
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("Open a visible HTTP(S) preview to use DevTools.".into());
    }
    if already_open {
        return Ok(json!({ "surfaceId": format!("{key}:devtools") }));
    }
    let env = ensure_environment().await?;
    let controller = create_composition_controller(&env, hwnd).await?;
    let webview = controller.core_webview2()?;
    let surface = gpui_windows::CompositionSurface::new(hwnd)
        .ok_or("DirectComposition surface unavailable for DevTools")?;
    controller.set_root_visual_target(surface.visual_ptr())?;
    controller.set_bounds_mode(BOUNDS_MODE_USE_RAW_PIXELS);
    controller.set_should_detect_monitor_scale_changes(false);
    let scale = tab.borrow().viewport.scale;
    controller.set_rasterization_scale(scale as f64);
    controller.set_default_background_color(CoreWebView2Color {
        a: 255,
        r: 24,
        g: 24,
        b: 27,
    });

    // Bridge docked DevTools WebView messages to owner tab's WebView2/CDP!
    {
        let weak_tab = Rc::downgrade(tab);
        let dock_wv = webview.clone();
        let _ = webview.add_web_message_received(move |raw| {
            let Some(tab) = weak_tab.upgrade() else { return };
            let Ok(msg) = serde_json::from_str::<Value>(&raw) else { return };
            match msg["kind"].as_str() {
                Some("popout") => {
                    let _ = tab.borrow().webview.open_devtools_window();
                }
                Some("refresh") => {
                    let which = msg["tab"].as_str().unwrap_or("console").to_owned();
                    let owner_wv = tab.borrow().webview.clone();
                    let console_items: Vec<Value> = tab.borrow().console.iter().cloned().collect();
                    let net_items: Vec<Value> = tab.borrow().network.iter().cloned().collect();
                    if which == "console" {
                        let _ = dock_wv.post_web_message_as_string(
                            &json!({ "kind": "console", "items": console_items }).to_string(),
                        );
                    } else if which == "network" {
                        let _ = dock_wv.post_web_message_as_string(
                            &json!({ "kind": "network", "items": net_items }).to_string(),
                        );
                    } else if which == "dom" {
                        let dock_wv2 = dock_wv.clone();
                        let _ = owner_wv.call_cdp(
                            "Runtime.evaluate",
                            r#"{"expression":"document.documentElement.outerHTML.slice(0, 64000)","returnByValue":true}"#,
                            move |res| {
                                if let Ok(raw_json) = res
                                    && let Ok(v) = serde_json::from_str::<Value>(&raw_json)
                                {
                                    let html = v["result"]["value"].as_str().unwrap_or("");
                                    let _ = dock_wv2.post_web_message_as_string(
                                        &json!({ "kind": "dom", "html": html }).to_string(),
                                    );
                                }
                            },
                        );
                    }
                }
                Some("eval") => {
                    let code = msg["code"].as_str().unwrap_or("").to_owned();
                    let owner_wv = tab.borrow().webview.clone();
                    let dock_wv2 = dock_wv.clone();
                    let tab_rc = tab.clone();
                    let params = json!({ "expression": code, "returnByValue": false }).to_string();
                    let _ = owner_wv.call_cdp("Runtime.evaluate", &params, move |res| {
                        let text = match res.and_then(|s| serde_json::from_str::<Value>(&s).map_err(|e| e.to_string())) {
                            Ok(v) if !v["exceptionDetails"].is_null() => {
                                v["exceptionDetails"]["exception"]["description"]
                                    .as_str()
                                    .unwrap_or("Error")
                                    .to_owned()
                            }
                            Ok(v) => v["result"]["description"]
                                .as_str()
                                .map(str::to_owned)
                                .unwrap_or_else(|| v["result"]["value"].to_string()),
                            Err(e) => e,
                        };
                        {
                            let mut t = tab_rc.borrow_mut();
                            if t.console.len() >= MAX_RECORDS {
                                t.console.pop_front();
                            }
                            t.console.push_back(json!({ "type": "result", "text": text, "at": now_ms() }));
                        }
                        let items: Vec<Value> = tab_rc.borrow().console.iter().cloned().collect();
                        let _ = dock_wv2.post_web_message_as_string(
                            &json!({ "kind": "console", "items": items }).to_string(),
                        );
                    });
                }
                _ => {}
            }
        });
    }
    {
        let weak = Rc::downgrade(tab);
        let _ = controller.add_accelerator_key_pressed(move |ev| {
            let Some(tab) = weak.upgrade() else { return };
            handle_accelerator(&tab, true, hwnd, ev);
        });
    }
    let _ = webview.navigate_to_string(DOCK_HTML);

    let dock_inst = DockInstance {
        controller,
        webview,
        surface,
        visible: false,
        last_layout: None,
        hwnd,
    };
    {
        let mut t = tab.borrow_mut();
        t.dock = Some(dock_inst);
    }
    tab.borrow().session.event("devtools", json!({ "open": true }));
    HOST.with(|slot| {
        if let Some(host) = slot.borrow_mut().as_mut() {
            if let Some(layout) = host.pending_layouts.get(&(key.clone(), true)).copied() {
                apply_dock_layout(&mut tab.borrow_mut(), layout);
            }
            host.recount_visible();
        }
    });
    let _ = tab.borrow().session.dock.frames.0.try_send(FrameUpdate::Redraw);
    Ok(json!({ "surfaceId": format!("{key}:devtools") }))
}

fn close_dock(tab: &Rc<RefCell<WebViewTab>>) {
    let closed = {
        let mut t = tab.borrow_mut();
        if let Some(d) = t.dock.take() {
            return_focus_to_host(d.hwnd);
            let _ = d.controller.close();
            true
        } else {
            false
        }
    };
    if closed {
        tab.borrow().session.event("devtools", json!({ "open": false }));
        HOST.with(|s| {
            if let Some(h) = s.borrow().as_ref() {
                h.recount_visible();
            }
        });
    }
}

// ---------------------------------------------------------------------------
// Main RPC Dispatcher (runs on GPUI UI thread)
// ---------------------------------------------------------------------------

async fn handle_request(
    session: Arc<Session>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    if method == "__refreshGeometry" {
        if let Some(tab) = HOST.with(|s| s.borrow().as_ref().and_then(|h| h.tabs.get(&session.key).cloned())) {
            refresh_geometry(&tab, false).await;
            let hover = {
                let mut t = tab.borrow_mut();
                t.pointer.walked = false;
                t.visible && t.inspecting && !t.space_held && t.pointer.point.is_some()
            };
            if hover {
                hover_inspect(&tab, "hover", Value::Null).await;
            }
        }
        return Ok(Value::Null);
    }

    if method == "dialog" {
        let tab = HOST.with(|s| s.borrow().as_ref().and_then(|h| h.tabs.get(&session.key).cloned()));
        let (ev, deferral) = tab.and_then(|tab| tab.borrow_mut().dialog.take()).ok_or("The page isn't showing a dialog.")?;
        if params["accept"] == true {
            if let Some(text) = params["text"].as_str() {
                ev.set_result_text(text);
            }
            ev.accept();
        }
        deferral.complete();
        session.event("dialog", Value::Null);
        return Ok(json!({ "ok": true }));
    }

    let local_only = params["localOnly"] == true;
    let local_startup = params["localStartup"] == true;

    if method == "close" {
        close_session_ui(&session.key);
        return Ok(Value::Null);
    }
    if method == "devtoolsClose" {
        if let Some(tab) = HOST.with(|s| s.borrow().as_ref().and_then(|h| h.tabs.get(&session.key).cloned())) {
            close_dock(&tab);
        }
        return Ok(Value::Null);
    }
    if method == "adopt" {
        let token = params["token"]
            .as_str()
            .ok_or("Missing popup token")?
            .to_owned();
        let popup = HOST
            .with(|slot| slot.borrow_mut().as_mut().and_then(|h| h.popups.remove(&token)))
            .ok_or("This new browser page is no longer available.")?;
        let tab = ensure_tab(&session, None, false).await?;
        let wv = tab.borrow().webview.clone();
        popup.args.set_new_window(&wv);
        popup.args.set_handled(true);
        popup.deferral.complete();
        if !popup.uri.is_empty() && popup.uri != "about:blank" {
            let _ = navigate_tab(&tab, &popup.uri).await;
        }
        return Ok(publish_state(&tab));
    }

    if method == "restart" {
        let prev_url = HOST.with(|s| {
            s.borrow()
                .as_ref()
                .and_then(|h| h.tabs.get(&session.key))
                .map(|t| tab_url_locked(&t.borrow()))
        });
        close_session_ui(&session.key);
        let tab = ensure_tab(&session, prev_url.as_deref(), local_only).await?;
        return Ok(publish_state(&tab));
    }

    // Methods requiring an existing tab for localOnly agent requests
    let existing = HOST.with(|s| s.borrow().as_ref().and_then(|h| h.tabs.get(&session.key).cloned()));
    if local_only {
        let Some(ref t) = existing else {
            return Err(LOCAL_ERROR.into());
        };
        let tb = t.borrow();
        let owned = params["_ownerOpen"] == true && session.agent_open.load(Relaxed);
        if (!tb.visible && !owned) || !local_address(&tab_url_locked(&tb)) {
            return Err(LOCAL_ERROR.into());
        }
    }

    if method == "navigate" {
        let raw_url = params["url"].as_str().ok_or("A valid browser URL is required.")?;
        let url = normalize_url(raw_url)?;
        if (local_only || local_startup) && !local_address(&url) {
            return Err(LOCAL_ERROR.into());
        }
        let tab = ensure_tab(&session, None, local_only || local_startup).await?;
        if !local_only && !local_startup {
            tab.borrow_mut().local_only = false;
        }
        return navigate_tab(&tab, &url).await;
    }

    let tab = match existing {
        Some(t) => t,
        None => ensure_tab(&session, None, local_only).await?,
    };

    match method {
        "state" => Ok(publish_state(&tab)),
        "back" => {
            let (wv, rx) = {
                let mut t = tab.borrow_mut();
                if !t.webview.can_go_back() {
                    return Ok(tab_state_locked(&t));
                }
                let (tx, rx) = async_channel::bounded(1);
                t.nav_waiters.push(tx);
                (t.webview.clone(), rx)
            };
            let _ = wv.go_back();
            wait_nav_or_timeout(&session, rx, NAV_TIMEOUT).await;
            tab.borrow_mut().loading = false;
            Ok(publish_state(&tab))
        }
        "forward" => {
            let (wv, rx) = {
                let mut t = tab.borrow_mut();
                if !t.webview.can_go_forward() {
                    return Ok(tab_state_locked(&t));
                }
                let (tx, rx) = async_channel::bounded(1);
                t.nav_waiters.push(tx);
                (t.webview.clone(), rx)
            };
            let _ = wv.go_forward();
            wait_nav_or_timeout(&session, rx, NAV_TIMEOUT).await;
            tab.borrow_mut().loading = false;
            Ok(publish_state(&tab))
        }
        "reload" => {
            let (wv, rx) = {
                let mut t = tab.borrow_mut();
                t.loading = true;
                t.error = None;
                let (tx, rx) = async_channel::bounded(1);
                t.nav_waiters.push(tx);
                (t.webview.clone(), rx)
            };
            publish_state(&tab);
            if params["ignoreCache"] == true {
                let _ = cdp_call(&wv, "Page.reload", &json!({ "ignoreCache": true })).await;
            } else {
                let _ = wv.reload();
            }
            wait_nav_or_timeout(&session, rx, NAV_TIMEOUT).await;
            tab.borrow_mut().loading = false;
            Ok(publish_state(&tab))
        }
        "clearData" => {
            // COREWEBVIEW2_BROWSING_DATA_KINDS: DISK_CACHE, or ALL_SITE | SERVICE_WORKERS.
            let kinds = if params["data"] == "cache" { 0x100 } else { 0x80 | 0x8000 };
            let (tx, rx) = async_channel::bounded(1);
            let wv = tab.borrow().webview.clone();
            wv.clear_browsing_data(kinds, move |done| {
                let _ = tx.try_send(done);
            })?;
            rx.recv().await.map_err(|_| "WebView2 didn't finish clearing data".to_owned())??;
            Ok(json!({ "ok": true }))
        }
        "stop" => {
            let wv = tab.borrow().webview.clone();
            let _ = wv.stop();
            tab.borrow_mut().loading = false;
            Ok(publish_state(&tab))
        }
        "history" => {
            let wv = tab.borrow().webview.clone();
            let hist = cdp_call(&wv, "Page.getNavigationHistory", &json!({}))
                .await
                .unwrap_or_else(|_| json!({ "entries": [], "currentIndex": -1 }));
            let raw_entries = hist["entries"].as_array().cloned().unwrap_or_default();
            let raw_idx = hist["currentIndex"].as_i64().unwrap_or(-1);
            let start = raw_entries.len().saturating_sub(200);
            let mut entries = Vec::new();
            let mut current_index: i64 = -1;
            for (i, entry) in raw_entries.iter().enumerate().skip(start) {
                let url = entry["url"].as_str().unwrap_or("");
                if local_only && !local_address(url) {
                    continue;
                }
                if i as i64 == raw_idx {
                    current_index = entries.len() as i64;
                }
                entries.push(json!({
                    "url": url,
                    "title": entry["title"].as_str().unwrap_or(""),
                }));
            }
            Ok(json!({ "entries": entries, "currentIndex": current_index }))
        }
        "console" => {
            let items: Vec<Value> = tab.borrow().console.iter().cloned().collect();
            Ok(Value::Array(items))
        }
        "network" => {
            let items: Vec<Value> = tab.borrow().network.iter().cloned().collect();
            Ok(Value::Array(items))
        }
        "snapshot" => read_page(&tab, Value::Null, Value::Null, Value::Null, Value::Null, None).await,
        "script" => {
            if local_only && params["restrict"] == true {
                tab.borrow_mut().local_only = true;
            }
            let wv = tab.borrow().webview.clone();
            // `timeout` makes V8 stop a script that never returns.
            let resp = cdp_call(
                &wv,
                "Runtime.evaluate",
                &json!({ "expression": params["expression"], "returnByValue": true, "timeout": params["timeout"] }),
            )
            .await?;
            if let Some(details) = resp.get("exceptionDetails") {
                let message = details["exception"]["description"].as_str().or_else(|| details["text"].as_str());
                return Err(message.unwrap_or("The page script failed.").to_owned());
            }
            Ok(resp["result"]["value"].clone())
        }
        "find" => read_page(&tab, Value::Null, json!("find"), Value::Null, params, None).await,
        "zoom" => {
            let factor = params["factor"].as_f64().filter(|f| f.is_finite()).ok_or("zoom needs a factor")?.clamp(0.25, 5.0);
            tab.borrow().controller.set_zoom_factor(factor)?;
            Ok(json!({ "factor": factor }))
        }
        "appearance" => {
            let (wv, scheme) = {
                let mut t = tab.borrow_mut();
                t.scheme = session.scheme_for(&tab_url_locked(&t));
                (t.webview.clone(), t.scheme)
            };
            cdp_call(&wv, "Emulation.setEmulatedMedia", &scheme_media(scheme)).await?;
            Ok(json!({ "scheme": scheme }))
        }
        "inspect" => {
            let enabled = params["enabled"].as_bool().unwrap_or(false);
            {
                let mut t = tab.borrow_mut();
                t.inspecting = enabled;
                t.inspector_epoch += 1;
                t.space_held = false;
                t.pointer = Default::default();
                t.hover_key.clear();
                if enabled && t.visible {
                    return_focus_to_host(t.hwnd);
                } else if !enabled {
                    t.selected.clear();
                    t.pins.clear();
                    t.annotation_key.clear();
                    t.anchor_key.clear();
                    t.managed_annotations = false;
                }
            }
            Ok(publish_state(&tab))
        }
        "pick" => {
            let x = params["x"].as_f64().ok_or("Missing pick x")?;
            let y = params["y"].as_f64().ok_or("Missing pick y")?;
            pick_element(&tab, x, y, false, Value::Null).await
        }
        "screenshot" => {
            if params["selected"].is_array() {
                // screenshotSelection
                let url = params["url"].as_str().unwrap_or("");
                let selected = params["selected"].as_array().cloned().unwrap_or_default();
                let cur_url = tab_url_locked(&tab.borrow());
                if url != cur_url || selected.is_empty() {
                    return Err("The selected elements are no longer available on this page.".into());
                }
                let geom = read_page(
                    &tab,
                    Value::Null,
                    json!("geometry"),
                    Value::Null,
                    json!({ "pins": [], "selected": selected }),
                    None,
                )
                .await?;
                let items = geom["selected"].as_array().cloned().unwrap_or_default();
                let vp = tab.borrow().viewport;
                let (mut l, mut t, mut r, mut b) = (vp.width as f64, vp.height as f64, 0.0_f64, 0.0_f64);
                for item in &items {
                    if let Ok((x, y, w, h)) = origin_rect(&item["rect"], vp) {
                        l = l.min(x);
                        t = t.min(y);
                        r = r.max(x + w);
                        b = b.max(y + h);
                    }
                }
                if r <= l || b <= t {
                    return Err("The selected elements are outside the page viewport.".into());
                }
                capture_screenshot(
                    &tab,
                    Some(json!({ "x": l, "y": t, "width": r - l, "height": b - t })),
                    false,
                    None,
                )
                .await
            } else {
                let rect = params.get("rect").filter(|v| v.is_object()).cloned();
                capture_screenshot(&tab, rect, true, None).await
            }
        }
        "annotations" => {
            let url = params["url"].as_str().unwrap_or("");
            let valid = {
                let t = tab.borrow();
                t.visible && t.inspecting && url == tab_url_locked(&t)
            };
            if !valid {
                return Ok(Value::Null);
            }
            {
                let mut t = tab.borrow_mut();
                t.managed_annotations = true;
                t.selected = params["selected"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default()
                    .into_iter()
                    .take(MAX_ANNOTATIONS)
                    .collect();
                let raw_pins = params["pins"].as_array().cloned().unwrap_or_default();
                t.draft_number = super::native_common::next_pin_number(&raw_pins);
                t.pins = raw_pins.into_iter().take(MAX_ANNOTATIONS).collect();
                t.annotation_revision += 1;
                t.anchor_key.clear();
            }
            refresh_geometry(&tab, true).await;
            Ok(Value::Null)
        }
        "emulation" => {
            let enabled = params["enabled"].as_bool().unwrap_or(false);
            let wv = tab.borrow().webview.clone();
            let config = if !enabled {
                let _ = cdp_call(&wv, "Emulation.clearDeviceMetricsOverride", &json!({})).await;
                let _ = cdp_call(
                    &wv,
                    "Emulation.setTouchEmulationEnabled",
                    &json!({ "enabled": false }),
                )
                .await;
                let _ = cdp_call(
                    &wv,
                    "Emulation.setUserAgentOverride",
                    &json!({ "userAgent": "" }),
                )
                .await;
                let _ = read_page(
                    &tab,
                    Value::Null,
                    json!("device-outline"),
                    Value::Null,
                    json!("off"),
                    None,
                )
                .await;
                EmulationConfig::default()
            } else {
                let width = params["width"].as_u64().unwrap_or(390).clamp(1, 4096) as u32;
                let height = params["height"].as_u64().unwrap_or(844).clamp(1, 4096) as u32;
                let dpr = params["dpr"].as_f64().unwrap_or(0.0) as f32;
                let scale_manual = params["scale"].as_f64().map(|v| v as f32);
                let touch = params["touch"].as_bool().unwrap_or(false);
                let mobile = params["mobile"].as_bool().unwrap_or(false);
                let xray = params["xray"].as_bool().unwrap_or(false);
                let rulers = params["rulers"].as_bool().unwrap_or(false);
                let ua_profile = params["uaProfile"].as_str().unwrap_or("none").to_owned();
                let eff_dpr = if dpr > 0.0 {
                    dpr
                } else {
                    tab.borrow().viewport.scale
                };
                let _ = cdp_call(
                    &wv,
                    "Emulation.setDeviceMetricsOverride",
                    &json!({
                        "width": width,
                        "height": height,
                        "deviceScaleFactor": eff_dpr,
                        "mobile": mobile,
                    }),
                )
                .await;
                let _ = cdp_call(
                    &wv,
                    "Emulation.setTouchEmulationEnabled",
                    &json!({ "enabled": touch }),
                )
                .await;
                let _ = read_page(
                    &tab,
                    Value::Null,
                    json!("device-outline"),
                    Value::Null,
                    json!(if xray { "on" } else { "off" }),
                    None,
                )
                .await;
                EmulationConfig {
                    enabled: true,
                    width,
                    height,
                    scale_manual,
                    dpr,
                    touch,
                    mobile,
                    xray,
                    rulers,
                    ua_profile,
                }
            };
            let ev = config.to_event_value();
            let layout_opt = {
                let mut t = tab.borrow_mut();
                t.emulation = config;
                t.last_layout
            };
            if let Some(layout) = layout_opt {
                apply_tab_layout(&mut tab.borrow_mut(), layout);
            }
            session.event("emulation-state", ev.clone());
            Ok(ev)
        }
        "pointer" => cdp_dispatch_pointer(&tab, &params).await,
        "key" => {
            let inspecting = tab.borrow().inspecting;
            if inspecting {
                let raw = params["key"].as_str().unwrap_or("").to_ascii_lowercase();
                let kind = params["kind"].as_str().unwrap_or("press");
                if raw == "space" || raw == " " {
                    let mut t = tab.borrow_mut();
                    t.space_held = kind != "up";
                    if t.space_held {
                        t.inspector_epoch += 1;
                        t.pointer = Default::default();
                        t.hover_key.clear();
                    }
                    return Ok(Value::Null);
                }
                if !tab.borrow().space_held && kind != "up" {
                    if raw == "arrowup" || raw == "up" {
                        tab.borrow_mut().inspector_epoch += 1;
                        tab.borrow_mut().pointer.walked = true;
                        hover_inspect(&tab, "walk", json!("up")).await;
                        return Ok(Value::Null);
                    }
                    if raw == "arrowdown" || raw == "down" {
                        tab.borrow_mut().inspector_epoch += 1;
                        tab.borrow_mut().pointer.walked = true;
                        hover_inspect(&tab, "walk", json!("down")).await;
                        return Ok(Value::Null);
                    }
                    if raw == "enter" || raw == "return" {
                        let hp = tab.borrow().pointer.point;
                        let walked = tab.borrow().pointer.walked;
                        if let Some((x, y)) = hp {
                            let mods = super::native_common::pick_modifiers(&params["modifiers"]);
                            return pick_element(&tab, x, y, walked, mods).await;
                        }
                    }
                }
                return Ok(Value::Null);
            }
            let wv = tab.borrow().webview.clone();
            cdp_dispatch_key(&wv, &params).await
        }
        "text" => {
            if tab.borrow().inspecting {
                return Ok(Value::Null);
            }
            let text = params["text"].as_str().unwrap_or("");
            if !text.is_empty() {
                let wv = tab.borrow().webview.clone();
                let _ = cdp_call(&wv, "Input.insertText", &json!({ "text": text })).await;
            }
            Ok(Value::Null)
        }
        "clipboard" => {
            if tab.borrow().inspecting {
                return Ok(json!({ "text": "" }));
            }
            let action = params["action"].as_str().unwrap_or("copy");
            let text = params["text"].as_str().unwrap_or("");
            let wv = tab.borrow().webview.clone();
            cdp_clipboard(&wv, action, text).await
        }
        "devtoolsOpen" => open_dock(&tab).await,
        "devtoolsInspect" => {
            let enabled = params["enabled"].as_bool().unwrap_or(false);
            let wv = tab.borrow().webview.clone();
            let mode = if enabled { "searchForNode" } else { "none" };
            let _ = cdp_call(&wv, "Overlay.enable", &json!({})).await;
            let _ = cdp_call(&wv, "Overlay.setInspectMode", &json!({ "mode": mode })).await;
            Ok(Value::Null)
        }
        "devtoolsPointer" | "devtoolsKey" | "devtoolsText" | "devtoolsClipboard" => {
            let dock_wv = tab.borrow().dock.as_ref().map(|d| d.webview.clone());
            let Some(wv) = dock_wv else {
                return Ok(Value::Null);
            };
            match method {
                "devtoolsKey" => cdp_dispatch_key(&wv, &params).await,
                "devtoolsText" => {
                    let text = params["text"].as_str().unwrap_or("");
                    if !text.is_empty() {
                        let _ = cdp_call(&wv, "Input.insertText", &json!({ "text": text })).await;
                    }
                    Ok(Value::Null)
                }
                "devtoolsClipboard" => {
                    let action = params["action"].as_str().unwrap_or("copy");
                    let text = params["text"].as_str().unwrap_or("");
                    cdp_clipboard(&wv, action, text).await
                }
                _ => Ok(Value::Null),
            }
        }
        other => Err(format!("unknown browser operation {other:?}")),
    }
}

#[cfg(test)]
mod tests {
    use super::super::native_common::{composite_surfaces, crop_png_to_css_rect};
    use super::*;

    #[test]
    fn normalize_url_matches_kavex_rules() {
        assert_eq!(normalize_url("").unwrap(), "about:blank");
        assert_eq!(normalize_url("about:blank").unwrap(), "about:blank");
        assert_eq!(normalize_url("localhost:3000").unwrap(), "http://localhost:3000");
        assert_eq!(normalize_url("127.0.0.1:8080/app").unwrap(), "http://127.0.0.1:8080/app");
        assert_eq!(normalize_url("example.com/docs").unwrap(), "https://example.com/docs");
        assert!(normalize_url("javascript:alert(1)").is_err());
        assert!(normalize_url("https://user:pass@example.com").is_err());
    }

    #[test]
    fn forwarded_shortcuts_include_the_code_as_well_as_the_key() {
        for (raw, key, code, vk) in [
            ("k", "k", "KeyK", 0x4B),
            ("K", "K", "KeyK", 0x4B),
            ("?", "?", "Slash", 0xBF),
            ("!", "!", "Digit1", 0x31),
            ("space", " ", "Space", 0x20),
            ("up", "ArrowUp", "ArrowUp", 0x26),
            ("f8", "F8", "F8", 0x77),
        ] {
            assert_eq!(map_cdp_key(raw), (key.to_owned(), code.to_owned(), vk));
        }
    }

    #[test]
    fn browser_shortcuts_survive_a_click_inside_webview2() {
        for (vk, expected) in [
            (b'T', "t"), (b'W', "w"), (b'L', "l"), (b'R', "r"), (b'F', "find"),
            (0xDB, "back"), (0xDD, "forward"), (0xBB, "zoom-in"), (0x6B, "zoom-in"),
            (0xBD, "zoom-out"), (0x6D, "zoom-out"), (b'0', "zoom-reset"), (0x60, "zoom-reset"),
        ] {
            assert_eq!(browser_shortcut(vk.into(), true, false, false, false), Some(expected));
            assert_eq!(browser_shortcut(vk.into(), true, false, false, true), None);
            assert_eq!(browser_shortcut(vk.into(), true, false, true, false), None);
            assert_eq!(browser_shortcut(vk.into(), false, false, false, false), None);
        }
        for vk in b"ACDKVXYZ" {
            assert_eq!(browser_shortcut((*vk).into(), true, false, false, false), None);
        }
        assert_eq!(browser_shortcut(0x7B, false, false, false, true), Some("devtools"));
        assert_eq!(browser_shortcut(b'D'.into(), true, true, false, false), Some("design"));
        assert_eq!(browser_shortcut(b'R'.into(), true, true, false, false), Some("hard-reload"));
        assert_eq!(browser_shortcut(0xBB, true, true, false, false), Some("zoom-in"));
        assert_eq!(browser_shortcut(b'F'.into(), true, true, false, false), None);
        // Ctrl+Shift+T goes to the app's keys, where the Browser mod's reopen-tab key binds it.
        assert_eq!(browser_shortcut(b'T'.into(), true, true, false, false), None);
        assert!(is_kavex_global_shortcut(b'T'.into(), true, true, false));
    }

    #[test]
    fn accelerator_never_intercepts_clipboard_or_typing() {
        // Ctrl+C, Ctrl+X, Ctrl+V, Ctrl+Shift+V, Ctrl+A, Ctrl+Z must stay native in WebView2!
        assert!(!is_kavex_global_shortcut(b'C' as u32, true, false, false));
        assert!(!is_kavex_global_shortcut(b'X' as u32, true, false, false));
        assert!(!is_kavex_global_shortcut(b'V' as u32, true, false, false));
        assert!(!is_kavex_global_shortcut(b'V' as u32, true, true, false));
        assert!(!is_kavex_global_shortcut(b'A' as u32, true, false, false));
        assert!(!is_kavex_global_shortcut(b'Z' as u32, true, false, false));
        assert!(!is_kavex_global_shortcut(b'C' as u32, true, true, false));
        // Command palette, tab switch, pane nav DO forward to GPUI
        assert!(is_kavex_global_shortcut(b'P' as u32, true, true, false));
        assert!(is_kavex_global_shortcut(0x09, true, false, false)); // Ctrl+Tab
        assert!(is_kavex_global_shortcut(b'1' as u32, false, false, true)); // Alt+1
    }

    #[test]
    fn composite_surfaces_blends_premultiplied_gpui_over_webview() {
        let mut gpui = image::RgbaImage::from_pixel(4, 4, image::Rgba([20, 30, 40, 255]));
        // Cutout region at (1..3, 1..3)
        gpui.put_pixel(1, 1, image::Rgba([0, 0, 0, 0])); // fully transparent cutout
        gpui.put_pixel(2, 1, image::Rgba([100, 0, 0, 128])); // ~50% premultiplied red overlay
        gpui.put_pixel(1, 2, image::Rgba([10, 20, 30, 255])); // opaque GPUI overlay (e.g. toast)
        gpui.put_pixel(2, 2, image::Rgba([0, 0, 0, 0]));

        let wv = image::RgbaImage::from_pixel(2, 2, image::Rgba([0, 200, 100, 255]));
        let mut png = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png, 2, 2);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            enc.write_header().unwrap().write_image_data(wv.as_raw()).unwrap();
        }
        let out = composite_surfaces(
            gpui,
            vec![CapturedSurface {
                fit_phys: (1, 1, 2, 2),
                clip_phys: (1, 1, 3, 3),
                png,
            }],
        );
        // Outside cutout: untouched GPUI chrome
        assert_eq!(*out.get_pixel(0, 0), image::Rgba([20, 30, 40, 255]));
        // Transparent cutout: exact WebView2 pixels
        assert_eq!(*out.get_pixel(1, 1), image::Rgba([0, 200, 100, 255]));
        // Translucent premultiplied overlay over WebView2
        let blended = *out.get_pixel(2, 1);
        assert_eq!(blended[0], 100);
        assert!((blended[1] as i32 - 100).abs() <= 1);
        assert!((blended[2] as i32 - 50).abs() <= 1);
        assert_eq!(blended[3], 255);
        // Opaque GPUI overlay over WebView2: stays GPUI
        assert_eq!(*out.get_pixel(1, 2), image::Rgba([10, 20, 30, 255]));
    }

    #[test]
    fn crop_png_to_css_rect_maps_hidpi_coordinates_accurately() {
        // 150x150 physical capture of a 100x100 CSS viewport (1.5x HiDPI).
        let mut full = image::RgbaImage::from_pixel(150, 150, image::Rgba([10, 14, 22, 255]));
        // Paint target element at CSS (20..60, 10..30) -> physical (30..90, 15..45)
        for y in 15..45 {
            for x in 30..90 {
                full.put_pixel(x, y, image::Rgba([124, 140, 255, 255]));
            }
        }
        let mut png = Vec::new();
        {
            let mut enc = png::Encoder::new(&mut png, 150, 150);
            enc.set_color(png::ColorType::Rgba);
            enc.set_depth(png::BitDepth::Eight);
            enc.write_header().unwrap().write_image_data(full.as_raw()).unwrap();
        }
        let vp = Viewport { width: 100, height: 100, scale: 1.5 };
        let (cropped_png, w, h) =
            crop_png_to_css_rect(&png, vp, (20.0, 10.0, 40.0, 20.0), false).unwrap();
        assert_eq!((w, h), (60, 30));
        let decoded = image::load_from_memory_with_format(&cropped_png, image::ImageFormat::Png)
            .unwrap()
            .to_rgba8();
        assert_eq!(decoded.dimensions(), (60, 30));
        assert_eq!(*decoded.get_pixel(0, 0), image::Rgba([124, 140, 255, 255]));
        assert_eq!(*decoded.get_pixel(59, 29), image::Rgba([124, 140, 255, 255]));
    }

    #[test]
    fn coalesce_queued_merges_moves_and_wheels_but_preserves_clicks() {
        let m1 = json!({"kind": "move", "x": 10.0, "y": 20.0, "viewport": {"width": 800, "height": 600}});
        let m2 = json!({"kind": "move", "x": 15.0, "y": 25.0, "viewport": {"width": 800, "height": 600}});
        let merged = try_coalesce_queued("pointer", &m1, "pointer", &m2).unwrap();
        assert_eq!(merged["x"], 15.0);
        assert_eq!(merged["y"], 25.0);
        let mut drag = m1.clone();
        drag["button"] = json!("left");
        assert!(try_coalesce_queued("pointer", &drag, "pointer", &m2).is_none());

        let down = json!({"kind": "down", "x": 15.0, "y": 25.0, "button": "left"});
        let up = json!({"kind": "up", "x": 15.0, "y": 25.0, "button": "left"});
        assert!(try_coalesce_queued("pointer", &m2, "pointer", &down).is_none());
        assert!(try_coalesce_queued("pointer", &down, "pointer", &up).is_none());
        assert!(try_coalesce_queued("pointer", &up, "pointer", &m2).is_none());

        let w1 = json!({"kind": "wheel", "x": 10.0, "y": 10.0, "deltaX": 0.0, "deltaY": 120.0});
        let w2 = json!({"kind": "wheel", "x": 10.0, "y": 10.0, "deltaX": 5.0, "deltaY": 60.0});
        let wmerged = try_coalesce_queued("pointer", &w1, "pointer", &w2).unwrap();
        assert_eq!(wmerged["deltaX"], 5.0);
        assert_eq!(wmerged["deltaY"], 180.0);

        // Local-only agent requests must never be coalesced.
        let local = json!({"kind": "move", "x": 20.0, "y": 30.0, "localOnly": true});
        assert!(try_coalesce_queued("pointer", &m1, "pointer", &local).is_none());
    }
}
