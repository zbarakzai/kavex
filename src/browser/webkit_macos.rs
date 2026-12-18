//! Native macOS browser engine backed by Apple's `WKWebView` composited directly
//! underneath GPUI's `CAMetalLayer` cutout for zero-copy 60/120 Hz GPU rendering.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use gpui::{App, Bounds, MouseButton, Pixels, Window};
use gpui_macos::webview::{self, NativeWebView, WebViewEvent};
use serde_json::{Value, json};

use super::native_common::{
    LOCAL_ERROR, MAX_ANNOTATIONS, MAX_RECORDS, READ_PAGE_JS, SELECT_ALL_JS, STYLE_FIELDS,
    crop_and_save_png, next_evidence_filename, normalize_url, now_ms, origin_rect, rect_key,
};
pub(crate) use super::native_common::CapturedSurface;
use super::actions::unless_dialog;
use super::{FrameUpdate, Session, Viewport, local_address};

const NAV_TIMEOUT: Duration = Duration::from_secs(12);
/// A page script that hasn't answered for this long has the page stuck.
const HUNG_AFTER: Duration = Duration::from_secs(1);

const INIT_BRIDGE_JS: &str = r#"(function(){
if(window.__kavexBridge) return;
window.__kavexBridge = true;
const post = (obj) => {
  try { window.webkit.messageHandlers.kavex.postMessage(JSON.stringify(obj)); } catch {}
};
for (const level of ['log','info','warn','error','debug']) {
  const orig = console[level];
  console[level] = function(...args) {
    try {
      const text = args.map(a => {
        if (typeof a === 'string') return a;
        try { return JSON.stringify(a); } catch { return String(a); }
      }).join(' ').slice(0, 2000);
      post({ kind: 'console', level, text, at: Date.now() });
    } catch {}
    return orig ? orig.apply(this, args) : undefined;
  };
}
window.addEventListener('error', (e) => {
  post({ kind: 'console', level: 'error', text: String(e.message || e.error || 'Error').slice(0, 2000), at: Date.now() });
});
window.addEventListener('unhandledrejection', (e) => {
  post({ kind: 'console', level: 'error', text: ('Unhandled rejection: ' + String(e.reason || '')).slice(0, 2000), at: Date.now() });
});
const origFetch = window.fetch;
if (typeof origFetch === 'function') {
  window.fetch = function(input, init) {
    const method = (init && init.method) || (input && input.method) || 'GET';
    const url = typeof input === 'string'
      ? input
      : (input instanceof URL ? input.href : ((input && input.url) || String(input)));
    const start = Date.now();
    return origFetch.apply(window, arguments).then(res => {
      post({ kind: 'network', method: String(method).toUpperCase(), url: String(url).slice(0, 1024), status: res.status, ok: res.ok, type: 'fetch', duration: Date.now() - start, at: start });
      return res;
    }, err => {
      post({ kind: 'network', method: String(method).toUpperCase(), url: String(url).slice(0, 1024), status: 0, ok: false, error: String(err).slice(0, 300), type: 'fetch', duration: Date.now() - start, at: start });
      throw err;
    });
  };
}
const xhrMeta = new WeakMap();
const origOpen = XMLHttpRequest.prototype.open;
const origSend = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open = function(method, url) {
  xhrMeta.set(this, {
    method: String(method || 'GET').toUpperCase(),
    url: String(url || '').slice(0, 1024),
  });
  return origOpen.apply(this, arguments);
};
XMLHttpRequest.prototype.send = function() {
  const start = Date.now();
  const done = (failed) => {
    const meta = xhrMeta.get(this) || { method: 'GET', url: '' };
    post({ kind: 'network', method: meta.method, url: meta.url, status: failed ? 0 : this.status, ok: !failed && this.status >= 200 && this.status < 400, type: 'xhr', duration: Date.now() - start, at: start });
  };
  this.addEventListener('load', () => done(false), { once: true });
  this.addEventListener('error', () => done(true), { once: true });
  this.addEventListener('abort', () => done(true), { once: true });
  return origSend.apply(this, arguments);
};
const notifyNav = () => post({ kind: 'nav', url: location.href, title: document.title || '' });
for (const fn of ['pushState', 'replaceState']) {
  const orig = history[fn];
  if (typeof orig === 'function') {
    history[fn] = function() {
      const r = orig.apply(this, arguments);
      notifyNav();
      return r;
    };
  }
}
window.addEventListener('popstate', notifyNav);
window.addEventListener('hashchange', notifyNav);
window.addEventListener('DOMContentLoaded', notifyNav);
window.addEventListener('load', notifyNav);
// Nested scrollers and momentum can keep moving after the last wheel event.
let scrollPending = false;
window.addEventListener('scroll', () => {
  if (!window.kavexPicker || scrollPending) return;
  scrollPending = true;
  requestAnimationFrame(() => { scrollPending = false; post({ kind: 'scroll' }); });
}, { capture: true, passive: true });
})();"#;

const DOCK_REFRESH_MIN_INTERVAL: Duration = Duration::from_millis(200);

fn rewrite_webkit_url(url: &str) -> String {
    let Some((scheme, rest)) = url.split_once("://") else {
        return url.to_owned();
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return url.to_owned();
    }
    if let Some(after) = rest.strip_prefix("0.0.0.0")
        && (after.is_empty() || after.starts_with([':', '/', '?', '#']))
    {
        return format!("{scheme}://127.0.0.1{after}");
    }
    url.to_owned()
}

static HOST_READY: AtomicBool = AtomicBool::new(false);
static VISIBLE_SURFACE_COUNT: AtomicU64 = AtomicU64::new(0);
static NEXT_TAB_ID: AtomicU64 = AtomicU64::new(1);
static UI_TX: Mutex<Option<async_channel::Sender<UiMsg>>> = Mutex::new(None);
static LOCAL_ONLY_TABS: Mutex<Option<HashMap<u64, bool>>> = Mutex::new(None);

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
    WebEvent(WebViewEvent),
    Blocked {
        tab_id: u64,
        url: String,
    },
    Shutdown,
}

#[derive(Clone, Copy, PartialEq)]
struct SurfaceLayout {
    fit: (f64, f64, f64, f64),
    clip: (f64, f64, f64, f64),
    scale: f32,
}

#[derive(Clone)]
struct EmulationConfig {
    enabled: bool,
    width: u32,
    height: u32,
    dpr: f64,
    mobile: bool,
    touch: bool,
    xray: bool,
    rulers: bool,
    ua_profile: String,
}

/// Sites pick their phone or tablet layout from these. Every iPhone has the same one, and so
/// has every iPad.
fn device_user_agent(profile: &str) -> Option<&'static str> {
    if profile.starts_with("iphone-") {
        Some("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")
    } else if profile.starts_with("ipad-") {
        Some("Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1")
    } else if matches!(profile, "pixel-10" | "galaxy-s25-ultra" | "android-mobile") {
        Some("Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Mobile Safari/537.36")
    } else {
        None
    }
}

impl EmulationConfig {
    fn from_value(params: &Value) -> Self {
        Self {
            enabled: params["enabled"] == true,
            width: params["width"].as_u64().unwrap_or(0) as u32,
            height: params["height"].as_u64().unwrap_or(0) as u32,
            dpr: params["dpr"].as_f64().unwrap_or(0.0),
            mobile: params["mobile"] == true,
            touch: params["touch"] == true,
            xray: params["xray"] == true,
            rulers: params["rulers"] == true,
            ua_profile: params["uaProfile"].as_str().unwrap_or("none").to_owned(),
        }
    }
}

impl Default for EmulationConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            width: 0,
            height: 0,
            dpr: 0.0,
            mobile: false,
            touch: false,
            xray: false,
            rulers: false,
            ua_profile: "none".into(),
        }
    }
}

struct WebKitTab {
    tab_id: u64,
    key: String,
    session: Arc<Session>,
    webview: NativeWebView,
    dock_webview: Option<NativeWebView>,
    dock_tab_id: Option<u64>,
    visible: bool,
    last_visible: bool,
    last_dock_visible: bool,
    url: String,
    // The document on screen; `url` may already name the page it is leaving for.
    page_url: String,
    pending_url: Option<String>,
    // The page on screen, also while another one is asked for.
    committed_url: String,
    title: String,
    loading: bool,
    error: Option<String>,
    can_back: bool,
    can_forward: bool,
    local_only: bool,
    inspecting: bool,
    space_held: bool,
    pointer: super::native_common::InspectorPointer,
    document_epoch: u64,
    viewport: Viewport,
    layout: Option<SurfaceLayout>,
    // Where the page goes without a device preview.
    panel_layout: Option<SurfaceLayout>,
    dock_layout: Option<SurfaceLayout>,
    emulation: EmulationConfig,
    zoom: f64,
    scheme: &'static str,
    console_records: VecDeque<Value>,
    network_records: VecDeque<Value>,
    last_dock_refresh: Option<Instant>,
    selected: Vec<Value>,
    pins: Vec<Value>,
    last_anchor: Value,
    region_evidence: HashMap<String, Value>,
    nav_waiters: Vec<async_channel::Sender<Result<(), String>>>,
    // Page scripts still waiting for an answer, oldest first.
    evals: Vec<(Instant, async_channel::Sender<Result<String, String>>)>,
    // What the agent lock last kept from opening: (address, when, as a new window).
    blocked: Option<(String, u64, bool)>,
}

impl WebKitTab {
    fn hung(&self) -> bool {
        self.evals.first().is_some_and(|(at, _)| at.elapsed() >= HUNG_AFTER)
    }

    /// WebKit drops a navigation the page's beforeunload prompt refused without reporting it.
    fn stay(&mut self, url: &str) {
        self.loading = false;
        self.pending_url = None;
        self.url = url.to_owned();
        if self.title.is_empty() {
            self.title = self.webview.title();
        }
        emit_tab_state(self);
    }

    fn keep_local(&mut self) {
        self.local_only = true;
        if let Some(map) = LOCAL_ONLY_TABS.lock().unwrap().as_mut() {
            map.insert(self.tab_id, true);
        }
    }

    /// A device preview lays out at the device's own CSS size: WebKit divides the view's size by
    /// the page zoom, so the zoom follows the scale it's drawn at.
    fn place(&mut self, layout: SurfaceLayout, show: bool) {
        let (mut fit, mut zoom) = (layout.fit, self.zoom);
        if self.emulation.enabled && self.emulation.width > 0 {
            fit.2 = fit.2.round().max(1.);
            fit.3 = fit.3.round().max(1.);
            // Just under, or dividing back can truncate to one pixel less.
            zoom = fit.2 / (self.emulation.width as f64 + 0.01);
        }
        self.webview.set_page_zoom(zoom);
        self.webview.set_layout(fit, layout.clip, show);
    }

    /// A device preview changes the page's size at once, not with the next paint: a covered window
    /// or another space's page isn't painted. The next paint sets the exact scale and place.
    fn resize_for_emulation(&mut self) {
        let show = self.should_show();
        if !self.emulation.enabled || self.emulation.width == 0 || self.emulation.height == 0 {
            if let Some(layout) = self.panel_layout {
                self.viewport.width = layout.fit.2.round() as u32;
                self.viewport.height = layout.fit.3.round() as u32;
                self.place(layout, show);
            } else {
                self.webview.set_page_zoom(self.zoom);
            }
        } else {
            self.viewport.width = self.emulation.width;
            self.viewport.height = self.emulation.height;
            let (width, height) = (self.emulation.width as f64, self.emulation.height as f64);
            let panel = self.panel_layout.map_or((0., 0., width, height), |layout| layout.clip);
            let scale = (panel.2 / width).min(panel.3 / height).clamp(0.1, 1.);
            let fit = (panel.0, panel.1, width * scale, height * scale);
            self.place(SurfaceLayout { fit, clip: fit, scale: 1. }, show);
        }
        self.last_visible = show;
        self.layout = None;
    }

    fn set_emulation(&mut self, params: &Value) {
        self.emulation = EmulationConfig::from_value(params);
        let ua = self.emulation.enabled.then(|| device_user_agent(&self.emulation.ua_profile)).flatten();
        self.webview.set_custom_user_agent(ua);
    }

    /// Sets the color scheme chosen for the host of `url`.
    fn use_scheme(&mut self, url: &str) {
        let scheme = self.session.scheme_for(url);
        if self.scheme != scheme {
            self.scheme = scheme;
            self.webview.set_dark_appearance(match scheme {
                "dark" => Some(true),
                "light" => Some(false),
                _ => None,
            });
        }
    }

    fn should_show(&self) -> bool {
        self.visible && self.error.is_none() && !self.url.is_empty() && self.url != "about:blank"
    }

    fn sync_native_visibility(&mut self) {
        let show = self.should_show();
        if show != self.last_visible {
            self.last_visible = show;
            if let Some(layout) = self.layout {
                self.place(layout, show);
            } else {
                self.webview.set_visible(show);
            }
        }
    }

    fn sync_native_gestures(&self) {
        self.webview.set_allows_gestures(!self.inspecting || self.space_held);
        self.webview.set_keys_to_host(self.inspecting);
    }

    fn sync_dock_visibility(&mut self) {
        if let Some(ref dv) = self.dock_webview
            && self.visible != self.last_dock_visible
        {
            self.last_dock_visible = self.visible;
            if let Some(layout) = self.dock_layout {
                dv.set_layout(layout.fit, layout.clip, self.visible);
            } else {
                dv.set_visible(self.visible);
            }
        }
    }
}

struct QueuedRequest {
    session: Arc<Session>,
    method: String,
    params: Value,
    reply: async_channel::Sender<Result<Value, String>>,
}

struct HostState {
    host_view: usize,
    evidence_dir: PathBuf,
    tabs: HashMap<String, Rc<RefCell<WebKitTab>>>,
    tab_by_id: HashMap<u64, String>,
    queues: HashMap<String, VecDeque<QueuedRequest>>,
    // The request loop draining each tab's queue; a replaced tab's old loop stops.
    busy: HashMap<String, u64>,
    next_loop: u64,
    pending_layouts: HashMap<(String, bool), SurfaceLayout>,
    pending_popups: HashMap<String, String>,
    next_popup_id: u64,
}

thread_local! {
    static HOST: RefCell<Option<HostState>> = const { RefCell::new(None) };
}

pub(crate) fn is_enabled() -> bool {
    !matches!(
        std::env::var("KAVEX_BROWSER_BACKEND").ok().as_deref(),
        Some("helper" | "playwright" | "chromium")
    )
}

pub(crate) fn unavailable_reason() -> Option<String> {
    if !is_enabled() {
        return Some("Browser helper is not installed (KAVEX_BROWSER_BACKEND=helper is set).".into());
    }
    if !HOST_READY.load(Relaxed) {
        return Some("Native browser unavailable: macOS WebKit view could not attach to this window.".into());
    }
    None
}

pub(crate) fn has_visible_surfaces() -> bool {
    is_enabled() && VISIBLE_SURFACE_COUNT.load(Relaxed) > 0
}

pub(super) fn window_host_view(window: &Window) -> Option<usize> {
    webview::host_ns_view(window)
}

pub(crate) fn attach_window(window: &Window, cx: &mut App) {
    if !is_enabled() {
        return;
    }
    let Some(host_view) = webview::host_ns_view(window) else {
        return;
    };
    let evidence_dir = crate::mods::app_dir().join("browser").join("evidence");

    let (tx, rx) = async_channel::unbounded::<UiMsg>();
    *UI_TX.lock().unwrap() = Some(tx.clone());
    *LOCAL_ONLY_TABS.lock().unwrap() = Some(HashMap::new());

    let event_tx = tx.clone();
    let blocked_tx = tx.clone();
    webview::set_callbacks(
        move |ev| {
            let _ = event_tx.try_send(UiMsg::WebEvent(ev));
        },
        move |tab_id, url| {
            if url.is_empty()
                || url == "about:blank"
                || url == "about:srcdoc"
                || url.starts_with("blob:")
                || url.starts_with("data:")
            {
                return true;
            }
            if !url.starts_with("http://") && !url.starts_with("https://") {
                return false;
            }
            let local_only = LOCAL_ONLY_TABS
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|m| m.get(&tab_id).copied())
                .unwrap_or(false);
            if local_only && !local_address(url) {
                let _ = blocked_tx.try_send(UiMsg::Blocked { tab_id, url: url.to_owned() });
                return false;
            }
            // Every main-frame load asks here first (links, redirects, back, an agent's
            // navigate), so the page never runs in the last host's scheme.
            HOST.with(|slot| {
                let Ok(slot) = slot.try_borrow() else { return };
                if let Some(host) = slot.as_ref()
                    && let Some(tab) = host.tab_by_id.get(&tab_id).and_then(|key| host.tabs.get(key))
                    && let Ok(mut tab) = tab.try_borrow_mut()
                    && tab.tab_id == tab_id
                {
                    tab.use_scheme(url);
                }
            });
            true
        },
    );
    webview::set_download_target(|name, url| {
        super::downloads::target(name, url).map(|path| path.to_string_lossy().into_owned())
    });

    HOST.with(|slot| {
        *slot.borrow_mut() = Some(HostState {
            host_view,
            evidence_dir,
            tabs: HashMap::new(),
            tab_by_id: HashMap::new(),
            queues: HashMap::new(),
            busy: HashMap::new(),
            next_loop: 0,
            pending_layouts: HashMap::new(),
            pending_popups: HashMap::new(),
            next_popup_id: 0,
        });
    });
    HOST_READY.store(true, Relaxed);

    let non_persistent = std::env::var_os("HERDR_APP_HOME").is_some();
    cx.spawn(async move |_| {
        webview::prewarm(non_persistent);
    })
    .detach();

    cx.spawn(async move |cx| {
        while let Ok(msg) = rx.recv().await {
            match msg {
                UiMsg::Shutdown => {
                    HOST.with(|slot| {
                        if let Some(mut host) = slot.borrow_mut().take() {
                            host.tabs.clear();
                            host.tab_by_id.clear();
                            host.queues.clear();
                            host.busy.clear();
                        }
                    });
                    VISIBLE_SURFACE_COUNT.store(0, Relaxed);
                    HOST_READY.store(false, Relaxed);
                    break;
                }
                UiMsg::Visibility { key, visible } => {
                    handle_visibility(&key, visible);
                }
                UiMsg::Close { key } => {
                    close_tab(&key);
                }
                UiMsg::CaptureVisible { reply } => {
                    cx.spawn(async move |_| {
                        let out = capture_visible_impl().await;
                        let _ = reply.send(out).await;
                    })
                    .detach();
                }
                UiMsg::WebEvent(ev) => {
                    handle_web_event(ev);
                }
                UiMsg::Blocked { tab_id, url } => {
                    with_tab_by_id(tab_id, |tab| {
                        tab.blocked = Some((url, now_ms(), false));
                        emit_tab_state(tab);
                    });
                }
                UiMsg::Request {
                    session,
                    method,
                    params,
                    reply,
                } => {
                    enqueue_request(session, method, params, reply, cx);
                }
            }
        }
    })
    .detach();
}

pub(crate) async fn request(
    session: Arc<Session>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let Some(tx) = UI_TX.lock().unwrap().clone() else {
        return Err("macOS WebKit browser engine is not initialized".into());
    };
    let (reply_tx, reply_rx) = async_channel::bounded(1);
    tx.send(UiMsg::Request {
        session,
        method: method.to_owned(),
        params,
        reply: reply_tx,
    })
    .await
    .map_err(|_| "macOS WebKit browser engine shut down".to_owned())?;
    reply_rx
        .recv()
        .await
        .map_err(|_| "macOS WebKit browser request cancelled".to_owned())?
}

pub(crate) fn fire_request(session: Arc<Session>, method: &str, params: Value) {
    let Some(tx) = UI_TX.lock().unwrap().clone() else {
        return;
    };
    let (reply_tx, _reply_rx) = async_channel::bounded(1);
    let _ = tx.try_send(UiMsg::Request {
        session,
        method: method.to_owned(),
        params,
        reply: reply_tx,
    });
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
    if let Some(tx) = UI_TX.lock().unwrap().take() {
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

pub(super) fn surface_ready(key: &str, dock: bool) -> bool {
    HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return false;
        };
        let Some(tab_rc) = host.tabs.get(key) else {
            return false;
        };
        let tab = tab_rc.borrow();
        if dock {
            tab.dock_webview.is_some()
        } else {
            tab.error.is_none() && !tab.url.is_empty() && tab.url != "about:blank"
        }
    })
}

pub(super) fn sync_surface_layout(
    key: &str,
    dock: bool,
    host_view: usize,
    fit: Bounds<Pixels>,
    clip: Bounds<Pixels>,
    viewport: Viewport,
    scale: f32,
) {
    let layout = SurfaceLayout {
        fit: (
            f32::from(fit.origin.x) as f64,
            f32::from(fit.origin.y) as f64,
            f32::from(fit.size.width) as f64,
            f32::from(fit.size.height) as f64,
        ),
        clip: (
            f32::from(clip.origin.x) as f64,
            f32::from(clip.origin.y) as f64,
            f32::from(clip.size.width) as f64,
            f32::from(clip.size.height) as f64,
        ),
        scale,
    };
    let tab_rc = HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            return None;
        };
        if host_view != 0 && host.host_view == 0 {
            host.host_view = host_view;
        }
        match host.tabs.get(key).cloned() {
            Some(tab_rc) => Some(tab_rc),
            None => {
                host.pending_layouts.insert((key.to_owned(), dock), layout);
                None
            }
        }
    });
    let Some(tab_rc) = tab_rc else {
        return;
    };
    let mut tab = tab_rc.borrow_mut();
    if dock {
        if tab.dock_layout != Some(layout) || tab.last_dock_visible != tab.visible {
            let was_visible = tab.last_dock_visible;
            tab.dock_layout = Some(layout);
            tab.last_dock_visible = tab.visible;
            if (tab.visible || was_visible)
                && let Some(ref dv) = tab.dock_webview
            {
                dv.set_layout(layout.fit, layout.clip, tab.visible);
            }
        }
    } else {
        tab.viewport = viewport;
        if !tab.emulation.enabled {
            tab.panel_layout = Some(layout);
        }
        let show = tab.should_show();
        if tab.layout != Some(layout) || tab.last_visible != show {
            let was_visible = tab.last_visible;
            tab.layout = Some(layout);
            tab.last_visible = show;
            if show || was_visible {
                tab.place(layout, show);
            }
        }
    }
}

pub(super) fn focus_surface(key: &str, dock: bool) -> bool {
    let tab_rc = HOST.with(|slot| {
        slot.borrow()
            .as_ref()
            .and_then(|host| host.tabs.get(key).cloned())
    });
    let Some(tab_rc) = tab_rc else {
        return false;
    };
    let tab = tab_rc.borrow();
    if dock {
        if let Some(ref dv) = tab.dock_webview
            && tab.visible
        {
            return dv.focus();
        }
        false
    } else if tab.should_show() {
        tab.webview.focus()
    } else {
        false
    }
}

pub(super) fn return_focus_to_host(host_view: usize) {
    webview::return_focus_to_host(host_view);
}

pub(super) fn forward_pointer_or_wheel(
    key: &str,
    dock: bool,
    kind: &str,
    button: Option<MouseButton>,
    strip_command: bool,
) -> bool {
    let tab_id = HOST.with(|slot| {
        let borrow = slot.borrow();
        let host = borrow.as_ref()?;
        let tab_rc = host.tabs.get(key)?;
        let tab = tab_rc.borrow();
        if dock {
            tab.dock_tab_id
        } else {
            Some(tab.tab_id)
        }
    });
    match tab_id {
        Some(id) => webview::forward_event_for_tab(id, kind, button, strip_command),
        None => false,
    }
}

fn update_visible_count(host: &HostState) {
    let count = host
        .tabs
        .values()
        .filter(|t| t.borrow().should_show())
        .count() as u64;
    VISIBLE_SURFACE_COUNT.store(count, Relaxed);
}

fn handle_visibility(key: &str, visible: bool) {
    let tab_rc = HOST.with(|slot| {
        slot.borrow()
            .as_ref()
            .and_then(|host| host.tabs.get(key).cloned())
    });
    if let Some(tab_rc) = tab_rc {
        let mut tab = tab_rc.borrow_mut();
        tab.visible = visible;
        if !visible {
            tab.space_held = false;
            tab.sync_native_gestures();
            tab.webview.unfocus();
            if let Some(ref dv) = tab.dock_webview {
                dv.unfocus();
            }
        }
        tab.sync_native_visibility();
        tab.sync_dock_visibility();
        if !visible && tab.inspecting {
            tab.selected.clear();
            tab.pins.clear();
            tab.pointer = Default::default();
            tab.session.clear_highlight();
        }
        let _ = tab.session.frames.0.force_send(FrameUpdate::Redraw);
    }
    HOST.with(|slot| {
        if let Some(host) = slot.borrow().as_ref() {
            update_visible_count(host);
        }
    });
}

fn close_tab(key: &str) {
    let removed = HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            return None;
        };
        let tab_rc = host.tabs.remove(key);
        if let Some(ref tab_rc) = tab_rc {
            let tab = tab_rc.borrow();
            host.tab_by_id.remove(&tab.tab_id);
            if let Some(dock_id) = tab.dock_tab_id {
                host.tab_by_id.remove(&dock_id);
            }
            if let Some(map) = LOCAL_ONLY_TABS.lock().unwrap().as_mut() {
                map.remove(&tab.tab_id);
            }
        }
        host.queues.remove(key);
        host.busy.remove(key);
        host.pending_layouts.remove(&(key.to_owned(), false));
        host.pending_layouts.remove(&(key.to_owned(), true));
        update_visible_count(host);
        tab_rc
    });
    if let Some(tab_rc) = removed {
        let mut tab = tab_rc.borrow_mut();
        tab.space_held = false;
        tab.webview.unfocus();
        if let Some(ref dv) = tab.dock_webview {
            dv.unfocus();
        }
        for w in std::mem::take(&mut tab.nav_waiters) {
            let _ = w.try_send(Err("Browser tab closed".into()));
        }
        for (_, w) in std::mem::take(&mut tab.evals) {
            let _ = w.try_send(Err("The page was closed or restarted.".into()));
        }
    }
}

/// Close a tab but keep where it was drawn, so the next web view for the same
/// session takes its place. Returns the address it showed and its agent lock.
fn reset_tab(key: &str) -> (String, bool) {
    let (url, local_only, layout, dock_layout) = HOST.with(|slot| {
        let borrow = slot.borrow();
        match borrow.as_ref().and_then(|host| host.tabs.get(key)) {
            Some(tab_rc) => {
                let t = tab_rc.borrow();
                if t.hung() {
                    t.webview.kill_content_process();
                }
                (t.url.clone(), t.local_only, t.panel_layout.or(t.layout), t.dock_layout)
            }
            None => (String::new(), false, None, None),
        }
    });
    close_tab(key);
    HOST.with(|slot| {
        if let Some(host) = slot.borrow_mut().as_mut() {
            if let Some(layout) = layout {
                host.pending_layouts.insert((key.to_owned(), false), layout);
            }
            if let Some(layout) = dock_layout {
                host.pending_layouts.insert((key.to_owned(), true), layout);
            }
        }
    });
    (url, local_only)
}

/// A page stuck in a script never answers a load or a reload, and WebKit can't
/// stop the script: a fresh web view (and content process) replaces it.
fn reset_if_hung(key: &str) -> Option<(String, bool)> {
    let hung = HOST.with(|slot| {
        let borrow = slot.borrow();
        let tab = borrow.as_ref().and_then(|host| host.tabs.get(key))?.borrow();
        Some(tab.hung())
    });
    hung.unwrap_or(false).then(|| reset_tab(key))
}

fn emit_tab_state(tab: &WebKitTab) {
    let state = json!({
        "url": tab.url,
        "title": tab.title,
        "loading": tab.loading,
        "error": tab.error,
        "blocked": tab.blocked.as_ref().map(|(url, at, window)| json!({"url": url, "at": at, "window": window})),
        "canBack": tab.can_back,
        "canForward": tab.can_forward,
        "canGoBack": tab.can_back,
        "canGoForward": tab.can_forward,
        "inspecting": tab.inspecting,
        "emulation": {
            "enabled": tab.emulation.enabled,
            "width": tab.emulation.width,
            "height": tab.emulation.height,
            "dpr": tab.emulation.dpr,
            "mobile": tab.emulation.mobile,
            "touch": tab.emulation.touch,
            "xray": tab.emulation.xray,
            "rulers": tab.emulation.rulers,
            "uaProfile": tab.emulation.ua_profile,
        }
    });
    tab.session.event("state", state);
    let _ = tab.session.frames.0.force_send(FrameUpdate::Redraw);
}

fn handle_web_event(ev: WebViewEvent) {
    match ev {
        WebViewEvent::NavStart { tab_id, url } => {
            with_tab_by_id(tab_id, |tab| {
                tab.loading = true;
                tab.error = None;
                if !url.is_empty() && url != "about:blank" {
                    tab.url = url.clone();
                    tab.pending_url = Some(url);
                }
                tab.sync_native_visibility();
                emit_tab_state(tab);
            });
        }
        WebViewEvent::NavCommit {
            tab_id,
            url,
            title,
            can_back,
            can_forward,
        } => {
            with_tab_by_id(tab_id, |tab| {
                tab.document_epoch = tab.document_epoch.wrapping_add(1);
                tab.pointer = Default::default();
                tab.pins.clear();
                tab.selected.clear();
                tab.session.clear_highlight();
                tab.pending_url = None;
                tab.blocked = None;
                if !url.is_empty() {
                    tab.page_url = url.clone();
                    tab.url = url;
                }
                if !title.is_empty() {
                    tab.title = title;
                }
                tab.can_back = can_back;
                tab.can_forward = can_forward;
                tab.error = None;
                tab.region_evidence.clear();
                tab.committed_url = tab.url.clone();
                tab.use_scheme(&tab.url.clone());
                tab.sync_native_visibility();
                emit_tab_state(tab);
            });
        }
        WebViewEvent::NavFinish {
            tab_id,
            url,
            title,
            can_back,
            can_forward,
        } => {
            with_tab_by_id(tab_id, |tab| {
                tab.loading = false;
                tab.pending_url = None;
                if !url.is_empty() {
                    tab.url = url;
                }
                if !title.is_empty() {
                    tab.title = title;
                }
                tab.can_back = can_back;
                tab.can_forward = can_forward;
                tab.error = None;
                let waiters = std::mem::take(&mut tab.nav_waiters);
                for w in waiters {
                    let _ = w.try_send(Ok(()));
                }
                tab.sync_native_visibility();
                emit_tab_state(tab);
            });
        }
        WebViewEvent::NavFail { tab_id, url, error } => {
            tracing::warn!(tab_id, %url, %error, "macOS WKWebView navigation failed");
            with_tab_by_id(tab_id, |tab| {
                tab.loading = false;
                let failed_url = if !url.is_empty() && url != "about:blank" {
                    Some(url)
                } else {
                    tab.pending_url.take()
                };
                if let Some(u) = failed_url {
                    tab.url = u;
                }
                tab.pending_url = None;
                tab.error = Some(error.clone());
                tab.sync_native_visibility();
                let waiters = std::mem::take(&mut tab.nav_waiters);
                for w in waiters {
                    let _ = w.try_send(Err(error.clone()));
                }
                emit_tab_state(tab);
            });
        }
        WebViewEvent::TitleChange { tab_id, title } => {
            with_tab_by_id(tab_id, |tab| {
                if !title.is_empty() && tab.title != title {
                    tab.title = title;
                    emit_tab_state(tab);
                }
            });
        }
        WebViewEvent::LoadingChange { tab_id, loading } => {
            with_tab_by_id(tab_id, |tab| {
                if !loading {
                    // A load that was stopped or became a download leaves the old page its own scheme.
                    let url = tab.webview.url();
                    tab.use_scheme(&url);
                }
                if tab.loading == loading {
                    return;
                }
                tab.loading = loading;
                if loading {
                    tab.error = None;
                    tab.sync_native_visibility();
                } else {
                    // A load that never committed (a blocked redirect, a cancel) leaves the
                    // document where it was.
                    if tab.pending_url.take().is_some() {
                        let url = tab.webview.url();
                        if !url.is_empty() {
                            tab.url = url;
                        }
                        for w in std::mem::take(&mut tab.nav_waiters) {
                            let _ = w.try_send(Ok(()));
                        }
                    }
                    tab.can_back = tab.webview.can_go_back();
                    tab.can_forward = tab.webview.can_go_forward();
                    if tab.title.is_empty() {
                        let title = tab.webview.title();
                        if !title.is_empty() {
                            tab.title = title;
                        }
                    }
                }
                emit_tab_state(tab);
            });
        }
        WebViewEvent::Popup {
            tab_id,
            url,
            activate,
        } => {
            HOST.with(|slot| {
                let mut borrow = slot.borrow_mut();
                let Some(host) = borrow.as_mut() else {
                    return;
                };
                let Some(key) = host.tab_by_id.get(&tab_id).cloned() else {
                    return;
                };
                let Some(tab_rc) = host.tabs.get(&key).cloned() else {
                    return;
                };
                // While an agent drives the page, new windows stay closed.
                if tab_rc.borrow().local_only {
                    let mut tab = tab_rc.borrow_mut();
                    tab.blocked = Some((url, now_ms(), true));
                    emit_tab_state(&tab);
                    return;
                }
                host.next_popup_id = host.next_popup_id.wrapping_add(1);
                let token = format!("wk-popup-{}", host.next_popup_id);
                if host.pending_popups.len() >= 64 {
                    host.pending_popups.clear();
                }
                host.pending_popups.insert(token.clone(), url.clone());
                tab_rc.borrow().session.event(
                    "popup",
                    json!({ "token": token, "url": url, "activate": activate }),
                );
            });
        }
        WebViewEvent::ProcessTerminated { tab_id } => {
            tracing::warn!(tab_id, "macOS WKWebView content process terminated");
            with_tab_by_id(tab_id, |tab| {
                tab.loading = false;
                tab.pending_url = None;
                let msg = "The page process ended unexpectedly. Reload to try again.".to_owned();
                tab.error = Some(msg.clone());
                tab.webview.answer_dialog(false, None);
                tab.session.event("dialog", Value::Null);
                tab.sync_native_visibility();
                let waiters = std::mem::take(&mut tab.nav_waiters);
                for w in waiters {
                    let _ = w.try_send(Err(msg.clone()));
                }
                emit_tab_state(tab);
            });
        }
        WebViewEvent::DownloadStarted { tab_id, id, url, path, total } => {
            let session = HOST.with(|slot| {
                let borrow = slot.borrow();
                let host = borrow.as_ref()?;
                let tab = host.tabs.get(host.tab_by_id.get(&tab_id)?)?;
                let session = tab.try_borrow().ok()?.session.clone();
                Some(session)
            });
            super::downloads::begin(session.as_deref(), format!("wk:{id}"), PathBuf::from(path), &url, total);
        }
        WebViewEvent::DownloadProgress { id, received, total } => {
            super::downloads::progress(&format!("wk:{id}"), received, total);
        }
        WebViewEvent::DownloadFinished { id, error } => {
            super::downloads::finish(&format!("wk:{id}"), error.map_or(Ok(()), Err));
        }
        WebViewEvent::Shortcut { tab_id, key } => {
            with_tab_by_id(tab_id, |tab| tab.session.event("shortcut", json!({ "key": key })));
        }
        WebViewEvent::Dialog { tab_id, kind, message, default_text } => {
            with_tab_by_id(tab_id, |tab| {
                if tab_id != tab.tab_id {
                    if let Some(dock) = &tab.dock_webview {
                        dock.answer_dialog(false, None);
                    }
                    return;
                }
                let url = if tab.page_url.is_empty() { &tab.url } else { &tab.page_url };
                let dialog = json!({ "kind": kind, "message": message, "defaultText": default_text, "url": url });
                tab.session.event("dialog", dialog);
            });
        }
        WebViewEvent::ScriptMessage { tab_id, body } => {
            let Ok(msg) = serde_json::from_str::<Value>(&body) else {
                return;
            };
            with_tab_by_id(tab_id, |tab| {
                match msg["kind"].as_str().unwrap_or("") {
                    "console" => {
                        let rec = json!({
                            "level": msg["level"].as_str().unwrap_or("log"),
                            "text": msg["text"].as_str().unwrap_or(""),
                            "at": msg["at"].as_u64().unwrap_or_else(now_ms),
                        });
                        if tab.console_records.len() >= MAX_RECORDS {
                            tab.console_records.pop_front();
                        }
                        tab.console_records.push_back(rec.clone());
                        tab.session.event("console", rec);
                        refresh_dock_html(tab, false);
                    }
                    "network" => {
                        let rec = json!({
                            "method": msg["method"].as_str().unwrap_or("GET"),
                            "url": msg["url"].as_str().unwrap_or(""),
                            "status": msg["status"].as_u64().unwrap_or(0),
                            "ok": msg["ok"].as_bool().unwrap_or(false),
                            "type": msg["type"].as_str().unwrap_or("fetch"),
                            "error": msg["error"],
                            "duration": msg["duration"].as_u64().unwrap_or(0),
                            "at": msg["at"].as_u64().unwrap_or_else(now_ms),
                        });
                        if tab.network_records.len() >= MAX_RECORDS {
                            tab.network_records.pop_front();
                        }
                        tab.network_records.push_back(rec.clone());
                        tab.session.event("network", rec);
                        refresh_dock_html(tab, false);
                    }
                    "scroll" if tab.inspecting && tab.visible => {
                        fire_request(tab.session.clone(), "scrollGeometry", Value::Null);
                    }
                    "nav" => {
                        if let Some(u) = msg["url"].as_str()
                            && !u.is_empty()
                        {
                            tab.page_url = u.to_owned();
                            tab.url = u.to_owned();
                        }
                        if let Some(t) = msg["title"].as_str()
                            && !t.is_empty()
                        {
                            tab.title = t.to_owned();
                        }
                        tab.can_back = tab.webview.can_go_back();
                        tab.can_forward = tab.webview.can_go_forward();
                        emit_tab_state(tab);
                    }
                    _ => {}
                }
            });
        }
    }
}

fn with_tab_by_id(tab_id: u64, f: impl FnOnce(&mut WebKitTab)) {
    HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return;
        };
        let Some(key) = host.tab_by_id.get(&tab_id) else {
            return;
        };
        let Some(tab_rc) = host.tabs.get(key) else {
            return;
        };
        {
            let mut tab = tab_rc.borrow_mut();
            f(&mut tab);
        }
        update_visible_count(host);
    });
}

fn ensure_tab(session: &Arc<Session>) -> Result<Rc<RefCell<WebKitTab>>, String> {
    HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let host = borrow
            .as_mut()
            .ok_or_else(|| "macOS WebKit host is not ready".to_owned())?;
        if let Some(existing) = host.tabs.get(&session.key) {
            return Ok(existing.clone());
        }
        let tab_id = NEXT_TAB_ID.fetch_add(1, Relaxed);
        let non_persistent = std::env::var_os("HERDR_APP_HOME").is_some();
        let webview = NativeWebView::new(tab_id, host.host_view, INIT_BRIDGE_JS, non_persistent)?;
        webview.set_mod_shortcuts(true);
        let pending_layout = host.pending_layouts.remove(&(session.key.clone(), false));
        let pending_dock_layout = host.pending_layouts.remove(&(session.key.clone(), true));
        let vp = if let Some(layout) = pending_layout {
            webview.set_layout(layout.fit, layout.clip, false);
            Viewport {
                width: (layout.fit.2.round() as u32).max(1),
                height: (layout.fit.3.round() as u32).max(1),
                scale: layout.scale.clamp(0.5, 4.0),
            }
        } else {
            Viewport {
                width: 1000,
                height: 700,
                scale: 2.0,
            }
        };
        let visible = session.shown.load(Relaxed);
        let tab = Rc::new(RefCell::new(WebKitTab {
            tab_id,
            key: session.key.clone(),
            session: session.clone(),
            webview,
            dock_webview: None,
            dock_tab_id: None,
            visible,
            last_visible: false,
            last_dock_visible: false,
            url: String::new(),
            page_url: String::new(),
            pending_url: None,
            committed_url: String::new(),
            title: String::new(),
            loading: false,
            error: None,
            can_back: false,
            can_forward: false,
            local_only: false,
            inspecting: false,
            space_held: false,
            pointer: Default::default(),
            document_epoch: 1,
            viewport: vp,
            layout: pending_layout,
            panel_layout: pending_layout,
            dock_layout: pending_dock_layout,
            emulation: EmulationConfig::default(),
            zoom: 1.,
            scheme: "system",
            console_records: VecDeque::new(),
            network_records: VecDeque::new(),
            last_dock_refresh: None,
            selected: Vec::new(),
            pins: Vec::new(),
            last_anchor: Value::Null,
            region_evidence: HashMap::new(),
            nav_waiters: Vec::new(),
            evals: Vec::new(),
            blocked: None,
        }));
        // A restarted page keeps its device preview.
        let emulation = session.emulation.lock().unwrap().clone();
        if emulation["enabled"] == true {
            let mut tab = tab.borrow_mut();
            tab.set_emulation(&emulation);
            tab.resize_for_emulation();
        }
        host.tabs.insert(session.key.clone(), tab.clone());
        host.tab_by_id.insert(tab_id, session.key.clone());
        Ok(tab)
    })
}

fn enqueue_request(
    session: Arc<Session>,
    method: String,
    params: Value,
    reply: async_channel::Sender<Result<Value, String>>,
    cx: &mut gpui::AsyncApp,
) {
    let key = session.key.clone();
    // Handle stop immediately out-of-band so a slow or stalled page can never
    // trap the Stop button behind an in-flight navigation or script request.
    if method == "stop" {
        HOST.with(|slot| {
            let borrow = slot.borrow();
            if let Some(host) = borrow.as_ref()
                && let Some(tab_rc) = host.tabs.get(&key)
            {
                let mut tab = tab_rc.borrow_mut();
                tab.webview.stop();
                tab.loading = false;
                tab.pending_url = None;
                for w in std::mem::take(&mut tab.nav_waiters) {
                    let _ = w.try_send(Err("Navigation stopped".into()));
                }
                emit_tab_state(&tab);
            }
        });
        let _ = reply.try_send(Ok(json!({ "ok": true })));
        return;
    }
    // A page script can run forever, and restart must always win: neither waits
    // behind (or holds) the tab's queue.
    if matches!(method.as_str(), "script" | "restart" | "dialog") {
        cx.spawn(async move |_| {
            let res = dispatch_request(session, &method, params).await;
            let _ = reply.send(res).await;
        })
        .detach();
        return;
    }
    let reset = matches!(method.as_str(), "navigate" | "reload").then(|| reset_if_hung(&key));
    let (method, params) = match reset.flatten() {
        Some((url, local)) if method == "reload" && !url.is_empty() && url != "about:blank" => {
            let mut params = params;
            params["url"] = json!(url);
            params["keepLocal"] = json!(local);
            ("navigate".to_owned(), params)
        }
        _ => (method, params),
    };

    let should_start = HOST.with(|slot| {
        let mut borrow = slot.borrow_mut();
        let Some(host) = borrow.as_mut() else {
            return None;
        };
        if matches!(method.as_str(), "navigate" | "adopt" | "reload" | "restart")
            && let Some(tab_rc) = host.tabs.get(&key)
        {
            let mut tab = tab_rc.borrow_mut();
            for w in std::mem::take(&mut tab.nav_waiters) {
                let _ = w.try_send(Err("Navigation superseded".into()));
            }
        }
        let q = host.queues.entry(key.clone()).or_default();
        let is_coalescible_move = method == "pointer" && params["kind"] == "move";
        if let Some(last) = q.back_mut()
            && last.method == method
            && (matches!(method.as_str(), "annotations" | "resize" | "scrollGeometry")
                || (is_coalescible_move && last.params["kind"] == "move"
                    && last.params["button"] == params["button"]
                    && last.params["modifiers"] == params["modifiers"]))
            && params["localOnly"] != true
        {
            last.params = params;
            return None;
        }
        q.push_back(QueuedRequest {
            session,
            method,
            params,
            reply,
        });
        if host.busy.contains_key(&key) {
            return None;
        }
        host.next_loop += 1;
        host.busy.insert(key.clone(), host.next_loop);
        Some(host.next_loop)
    });
    if let Some(id) = should_start {
        cx.spawn(async move |_| {
            loop {
                let next = HOST.with(|slot| {
                    let mut borrow = slot.borrow_mut();
                    let host = borrow.as_mut()?;
                    if host.busy.get(&key) != Some(&id) {
                        return None;
                    }
                    let item = host.queues.get_mut(&key).and_then(VecDeque::pop_front);
                    if item.is_none() {
                        host.busy.remove(&key);
                    }
                    item
                });
                let Some(req) = next else {
                    break;
                };
                let res = dispatch_request(req.session, &req.method, req.params).await;
                let _ = req.reply.send(res).await;
            }
        })
        .detach();
    }
}

async fn eval_raw(tab: &Rc<RefCell<WebKitTab>>, js: &str) -> Result<String, String> {
    let session = tab.borrow().session.clone();
    let (tx, rx) = async_channel::bounded(1);
    let waiter = tx.clone();
    let res = unless_dialog(&session, async {
        {
            let mut t = tab.borrow_mut();
            t.evals.push((Instant::now(), waiter.clone()));
            t.webview.eval_js_string(js, move |res| {
                let _ = tx.try_send(res);
            });
        }
        rx.recv()
            .await
            .map_err(|_| "WKWebView JS evaluation cancelled".to_owned())?
    })
    .await;
    tab.borrow_mut().evals.retain(|(_, w)| !w.same_channel(&waiter));
    res
}

async fn eval_json(tab: &Rc<RefCell<WebKitTab>>, js: &str) -> Result<Value, String> {
    let raw = eval_raw(tab, js).await?;
    if raw.is_empty() {
        Ok(Value::Null)
    } else {
        serde_json::from_str(&raw).map_err(|e| format!("invalid JS JSON response: {e}"))
    }
}

async fn read_page(
    tab: &Rc<RefCell<WebKitTab>>,
    point: Value,
    action: Value,
    direction: Value,
    entries: Value,
) -> Result<Value, String> {
    let (doc_epoch, namespace, emulated) = {
        let t = tab.borrow();
        (t.document_epoch, t.key.clone(), t.emulation.enabled)
    };
    let arg = json!({
        "point": point,
        "action": action,
        "direction": direction,
        "entries": entries,
        "styleFields": STYLE_FIELDS,
        "documentEpoch": doc_epoch,
        "namespace": namespace,
        "emulated": emulated,
    });
    let arg_json = serde_json::to_string(&arg).map_err(|e| e.to_string())?;
    let script = format!(
        "(() => {{ if (!globalThis.__kavexReadPage) {{ globalThis.__kavexReadPage = ({READ_PAGE_JS}); }} const r = globalThis.__kavexReadPage({arg_json}); return JSON.stringify(r === undefined ? null : r); }})()"
    );
    eval_json(tab, &script).await
}

async fn snapshot_png(
    tab: &Rc<RefCell<WebKitTab>>,
    rect: Option<(f64, f64, f64, f64)>,
    width: Option<f64>,
) -> Result<Vec<u8>, String> {
    let session = tab.borrow().session.clone();
    unless_dialog(&session, async {
        let (tx, rx) = async_channel::bounded(1);
        tab.borrow().webview.take_snapshot_png(rect, width, move |res| {
            let _ = tx.try_send(res);
        });
        rx.recv()
            .await
            .map_err(|_| "WKWebView snapshot cancelled".to_owned())?
    })
    .await
}

async fn capture_visible_impl() -> Vec<CapturedSurface> {
    let targets: Vec<(Rc<RefCell<WebKitTab>>, SurfaceLayout, bool)> = HOST.with(|slot| {
        let borrow = slot.borrow();
        let Some(host) = borrow.as_ref() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        for tab_rc in host.tabs.values() {
            let tab = tab_rc.borrow();
            if !tab.visible {
                continue;
            }
            if tab.should_show()
                && let Some(layout) = tab.layout
            {
                out.push((tab_rc.clone(), layout, false));
            }
            if tab.dock_webview.is_some()
                && let Some(layout) = tab.dock_layout
            {
                out.push((tab_rc.clone(), layout, true));
            }
        }
        out
    });

    let mut captured = Vec::new();
    for (tab_rc, layout, is_dock) in targets {
        let png = if is_dock {
            let (tx, rx) = async_channel::bounded(1);
            {
                let tab = tab_rc.borrow();
                let Some(dock) = tab.dock_webview.as_ref() else {
                    continue;
                };
                dock.take_snapshot_png(None, None, move |res| {
                    let _ = tx.try_send(res);
                });
            }
            rx.recv().await.ok().and_then(Result::ok)
        } else {
            snapshot_png(&tab_rc, None, None).await.ok()
        };
        let Some(png) = png else {
            continue;
        };
        let s = layout.scale as f64;
        let fit_phys = (
            (layout.fit.0 * s).round() as i32,
            (layout.fit.1 * s).round() as i32,
            (layout.fit.2 * s).round() as i32,
            (layout.fit.3 * s).round() as i32,
        );
        let clip_phys = (
            (layout.clip.0 * s).round() as i32,
            (layout.clip.1 * s).round() as i32,
            ((layout.clip.0 + layout.clip.2) * s).round() as i32,
            ((layout.clip.1 + layout.clip.3) * s).round() as i32,
        );
        captured.push(CapturedSurface {
            fit_phys,
            clip_phys,
            png,
        });
    }
    captured
}

async fn wait_for_navigation(tab: &Rc<RefCell<WebKitTab>>) -> Result<(), String> {
    let (tx, rx) = async_channel::bounded(1);
    let session = {
        let mut t = tab.borrow_mut();
        if !t.loading {
            return Ok(());
        }
        t.nav_waiters.push(tx.clone());
        t.session.clone()
    };
    std::thread::spawn(move || {
        std::thread::sleep(NAV_TIMEOUT);
        let _ = tx.try_send(Err("Timed out waiting for page load".into()));
    });
    unless_dialog(&session, async { rx.recv().await.unwrap_or_else(|_| Err("Navigation cancelled".into())) }).await
}

async fn navigate_tab(
    tab: &Rc<RefCell<WebKitTab>>,
    raw_url: &str,
    local_only: bool,
    local_startup: bool,
) -> Result<Value, String> {
    let url = normalize_url(raw_url)?;
    if (local_only || local_startup) && url != "about:blank" && !local_address(&url) {
        return Err(LOCAL_ERROR.into());
    }
    let started = now_ms();
    let effective_url = rewrite_webkit_url(&url);
    {
        let mut t = tab.borrow_mut();
        t.local_only = local_only;
        if let Some(map) = LOCAL_ONLY_TABS.lock().unwrap().as_mut() {
            map.insert(t.tab_id, local_only);
        }
        for w in std::mem::take(&mut t.nav_waiters) {
            let _ = w.try_send(Err("Navigation superseded".into()));
        }
        t.loading = true;
        t.error = None;
        t.title.clear();
        t.url = effective_url.clone();
        t.pending_url = Some(effective_url.clone());
        t.sync_native_visibility();
        emit_tab_state(&t);
        t.webview.navigate(&effective_url);
    }
    HOST.with(|slot| {
        if let Some(host) = slot.borrow().as_ref() {
            update_visible_count(host);
        }
    });

    // Interactive UI navigations return immediately so the tab request queue never
    // stalls behind a slow page load; live WebView events stream state updates.
    if !local_only {
        return Ok(json!({ "ok": true }));
    }

    let wait_res = wait_for_navigation(tab).await;
    let need_title = {
        let t = tab.borrow();
        wait_res.is_ok() && t.title.is_empty() && t.error.is_none() && !t.loading
    };
    if need_title
        && let Ok(meta) = eval_json(
            tab,
            "JSON.stringify({title: document.title || '', url: location.href || ''})",
        )
        .await
    {
        let mut t = tab.borrow_mut();
        if let Some(title) = meta["title"].as_str()
            && !title.is_empty()
        {
            t.title = title.to_owned();
        }
        if let Some(u) = meta["url"].as_str()
            && !u.is_empty()
            && u != "about:blank"
        {
            t.url = u.to_owned();
        }
        emit_tab_state(&t);
    }
    let t = tab.borrow();
    if local_only && !t.url.is_empty() && !local_address(&t.url) {
        return Err(LOCAL_ERROR.into());
    }
    if let Some((blocked, at, _)) = &t.blocked
        && *at >= started
    {
        return Err(format!("Kept the page on localhost: blocked {blocked}."));
    }
    Ok(json!({
        "url": t.url,
        "title": t.title,
        "loading": t.loading,
        "error": t.error,
        "canBack": t.can_back,
        "canForward": t.can_forward,
        "canGoBack": t.can_back,
        "canGoForward": t.can_forward,
        "inspecting": t.inspecting,
    }))
}

async fn dispatch_request(
    session: Arc<Session>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    if method == "close" {
        close_tab(&session.key);
        return Ok(json!({ "closed": true }));
    }
    if method == "state" {
        let existing = HOST.with(|s| s.borrow().as_ref().and_then(|h| h.tabs.get(&session.key).cloned()));
        if let Some(tab) = existing {
            let t = tab.borrow();
            return Ok(json!({
                "url": t.url,
                "title": t.title,
                "loading": t.loading,
                "error": t.error,
                "canBack": t.can_back,
                "canForward": t.can_forward,
                "canGoBack": t.can_back,
                "canGoForward": t.can_forward,
                "inspecting": t.inspecting,
            }));
        }
        return Ok(json!({
            "url": "",
            "title": "",
            "loading": false,
            "error": null,
            "canBack": false,
            "canForward": false,
            "canGoBack": false,
            "canGoForward": false,
            "inspecting": false,
        }));
    }

    if method == "dialog" {
        let tab = HOST.with(|s| s.borrow().as_ref().and_then(|h| h.tabs.get(&session.key).cloned()));
        let answered = tab.as_ref().is_some_and(|tab| tab.borrow().webview.answer_dialog(params["accept"] == true, params["text"].as_str()));
        if !answered {
            return Err("The page isn't showing a dialog.".into());
        }
        // Staying on a page that asked before leaving: it keeps its own scheme.
        if params["accept"] != true && let Some(tab) = &tab {
            let mut t = tab.borrow_mut();
            let url = t.committed_url.clone();
            t.use_scheme(&url);
        }
        session.event("dialog", Value::Null);
        if let Some((tab, url)) = tab.zip(params["stay"].as_str()) {
            tab.borrow_mut().stay(url);
        }
        return Ok(json!({ "ok": true }));
    }

    if method == "clearData" {
        let cache = params["data"] == "cache";
        let non_persistent = std::env::var_os("HERDR_APP_HOME").is_some();
        if non_persistent && !cache {
            let (tx, rx) = async_channel::bounded(1);
            let answered = tx.clone();
            webview::unregister_service_workers(move || {
                let _ = answered.try_send(());
            });
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_secs(2));
                let _ = tx.try_send(());
            });
            let _ = rx.recv().await;
        }
        let (tx, rx) = async_channel::bounded(1);
        webview::clear_website_data(non_persistent, cache, move || {
            let _ = tx.try_send(());
        });
        rx.recv().await.map_err(|_| "WebKit didn't finish clearing data".to_owned())?;
        return Ok(json!({ "ok": true }));
    }

    let local_only = params["localOnly"] == true;
    let local_startup = params["localStartup"] == true;

    if method == "restart" {
        let (prev_url, _) = reset_tab(&session.key);
        let tab = ensure_tab(&session)?;
        if local_only && !prev_url.is_empty() && prev_url != "about:blank" {
            return navigate_tab(&tab, &prev_url, true, false).await;
        }
        return Ok(json!({
            "url": "",
            "title": "",
            "loading": false,
            "error": null,
            "canBack": false,
            "canForward": false,
            "canGoBack": false,
            "canGoForward": false,
            "inspecting": false,
        }));
    }

    let tab = ensure_tab(&session)?;
    if local_only {
        let current_url = tab.borrow().url.clone();
        if method != "navigate" && !current_url.is_empty() && !local_address(&current_url) {
            return Err(LOCAL_ERROR.into());
        }
    }

    match method {
        "navigate" => {
            let raw_url = params["url"]
                .as_str()
                .ok_or_else(|| "A URL is required.".to_owned())?;
            let result = navigate_tab(&tab, raw_url, local_only, local_startup).await;
            if params["keepLocal"] == true {
                tab.borrow_mut().keep_local();
            }
            result
        }
        "adopt" => {
            let token = params["token"]
                .as_str()
                .ok_or_else(|| "A popup token is required.".to_owned())?;
            let raw_url = HOST
                .with(|slot| {
                    slot.borrow_mut()
                        .as_mut()
                        .and_then(|h| h.pending_popups.remove(token))
                })
                .ok_or_else(|| "The popup window is no longer available.".to_owned())?;
            navigate_tab(&tab, &raw_url, local_only, false).await
        }
        "back" => {
            let mut t = tab.borrow_mut();
            if !t.webview.can_go_back() {
                t.can_back = false;
                t.loading = false;
                emit_tab_state(&t);
            } else {
                t.loading = true;
                t.error = None;
                emit_tab_state(&t);
                t.webview.go_back();
            }
            Ok(json!({ "ok": true }))
        }
        "forward" => {
            let mut t = tab.borrow_mut();
            if !t.webview.can_go_forward() {
                t.can_forward = false;
                t.loading = false;
                emit_tab_state(&t);
            } else {
                t.loading = true;
                t.error = None;
                emit_tab_state(&t);
                t.webview.go_forward();
            }
            Ok(json!({ "ok": true }))
        }
        "reload" => {
            {
                let mut t = tab.borrow_mut();
                let had_error = t.error.is_some();
                let wv_url = t.webview.url();
                let target_url = t.url.clone();
                t.error = None;
                t.loading = true;
                t.pending_url = if target_url.is_empty() {
                    None
                } else {
                    Some(target_url.clone())
                };
                t.sync_native_visibility();
                emit_tab_state(&t);
                if (had_error || wv_url.is_empty() || wv_url == "about:blank")
                    && !target_url.is_empty()
                    && target_url != "about:blank"
                {
                    let effective = rewrite_webkit_url(&target_url);
                    t.webview.navigate(&effective);
                } else if params["ignoreCache"] == true {
                    t.webview.reload_from_origin();
                } else {
                    t.webview.reload();
                }
            }
            HOST.with(|slot| {
                if let Some(host) = slot.borrow().as_ref() {
                    update_visible_count(host);
                }
            });
            Ok(json!({ "ok": true }))
        }
        "stop" => {
            let mut t = tab.borrow_mut();
            t.webview.stop();
            t.loading = false;
            t.pending_url = None;
            for w in std::mem::take(&mut t.nav_waiters) {
                let _ = w.try_send(Err("Navigation stopped".into()));
            }
            emit_tab_state(&t);
            Ok(json!({ "ok": true }))
        }
        "history" => {
            let (entries, index) = tab.borrow().webview.history();
            let items: Vec<Value> = entries
                .into_iter()
                .map(|(url, title)| json!({ "url": url, "title": title }))
                .collect();
            Ok(json!({ "entries": items, "index": index }))
        }
        "visibility" => {
            let visible = params["visible"].as_bool().unwrap_or(false);
            handle_visibility(&session.key, visible);
            Ok(json!({ "visible": visible }))
        }
        "resize" => {
            let w = params["width"].as_u64().unwrap_or(1000).clamp(1, 4096) as u32;
            let h = params["height"].as_u64().unwrap_or(700).clamp(1, 4096) as u32;
            let scale = params["scale"].as_f64().unwrap_or(2.0).clamp(0.5, 4.0) as f32;
            let mut t = tab.borrow_mut();
            t.viewport = Viewport {
                width: w,
                height: h,
                scale,
            };
            Ok(json!({ "width": w, "height": h }))
        }
        "snapshot" => {
            let data = read_page(&tab, Value::Null, Value::Null, Value::Null, Value::Null).await?;
            Ok(data)
        }
        "script" => {
            let expression = params["expression"].as_str().ok_or("A page script is required.")?;
            if local_only && params["restrict"] == true {
                tab.borrow_mut().keep_local();
            }
            Ok(Value::String(eval_raw(&tab, expression).await?))
        }
        "console" => {
            let clear = params["clear"].as_bool().unwrap_or(false);
            let mut t = tab.borrow_mut();
            let entries: Vec<Value> = t.console_records.iter().cloned().collect();
            if clear {
                t.console_records.clear();
            }
            Ok(json!({ "entries": entries }))
        }
        "network" => {
            let clear = params["clear"].as_bool().unwrap_or(false);
            let mut t = tab.borrow_mut();
            let entries: Vec<Value> = t.network_records.iter().cloned().collect();
            if clear {
                t.network_records.clear();
            }
            Ok(json!({ "entries": entries }))
        }
        "inspect" => {
            let enabled = params["enabled"].as_bool().unwrap_or(false);
            {
                let mut t = tab.borrow_mut();
                t.inspecting = enabled;
                t.space_held = false;
                t.sync_native_gestures();
                if !enabled {
                    t.selected.clear();
                    t.pins.clear();
                    t.pointer = Default::default();
                    t.session.clear_highlight();
                }
                emit_tab_state(&t);
            }
            Ok(json!({ "inspecting": enabled }))
        }
        "annotations" => {
            let pins = params["pins"].as_array().cloned().unwrap_or_default();
            let selected = params["selected"].as_array().cloned().unwrap_or_default();
            {
                let mut t = tab.borrow_mut();
                if !t.visible || !t.inspecting || params["url"] != t.url {
                    return Ok(Value::Null);
                }
                t.last_anchor = Value::Null;
                t.pins = pins.into_iter().take(MAX_ANNOTATIONS).collect();
                t.selected = selected.into_iter().take(MAX_ANNOTATIONS).collect();
            }
            refresh_geometry(&tab).await;
            Ok(json!({ "ok": true }))
        }
        "pick" => {
            let x = params["x"].as_f64().ok_or("pick requires finite x")?;
            let y = params["y"].as_f64().ok_or("pick requires finite y")?;
            let modifiers = params["modifiers"].clone();
            pick_at(&tab, x, y, false, modifiers).await
        }
        "screenshot" => {
            let rect = params.get("rect").filter(|v| v.is_object()).cloned();
            let remember = params["rememberRegion"].as_bool().unwrap_or(true);
            capture_evidence(&tab, rect, remember).await
        }
        "scrollGeometry" => {
            let (active, pins) = {
                let t = tab.borrow();
                (t.visible && t.inspecting, !t.pins.is_empty() || !t.selected.is_empty())
            };
            if active {
                if pins {
                    refresh_geometry(&tab).await;
                }
                if !tab.borrow().space_held {
                    tab.borrow_mut().pointer.walked = false;
                    refresh_hover(&tab, None).await;
                }
            }
            Ok(Value::Null)
        }
        "pointer" => handle_pointer(&tab, params).await,
        "key" => handle_key(&tab, params).await,
        "text" => {
            let text = params["text"].as_str().unwrap_or("");
            if !text.is_empty() {
                let txt = serde_json::to_string(text).map_err(|e| e.to_string())?;
                let _ = eval_json(
                    &tab,
                    &format!("(() => {{ document.execCommand('insertText', false, {txt}); return 'null'; }})()"),
                )
                .await;
            }
            Ok(Value::Null)
        }
        "clipboard" => handle_clipboard(&tab, params).await,
        "emulation" => handle_emulation(&tab, params).await,
        "zoom" => {
            let factor = params["factor"].as_f64().filter(|f| f.is_finite()).ok_or("zoom needs a factor")?;
            let mut t = tab.borrow_mut();
            t.zoom = factor.clamp(0.25, 5.);
            if !t.emulation.enabled {
                t.webview.set_page_zoom(t.zoom);
            }
            Ok(json!({ "factor": t.zoom }))
        }
        "find" => read_page(&tab, Value::Null, json!("find"), Value::Null, params).await,
        "appearance" => {
            let mut t = tab.borrow_mut();
            let url = t.url.clone();
            t.use_scheme(&url);
            Ok(json!({ "scheme": t.scheme }))
        }
        "devtoolsOpen" => {
            open_dock(&tab)?;
            Ok(json!({ "open": true }))
        }
        "devtoolsClose" => {
            close_dock(&tab);
            Ok(json!({ "open": false }))
        }
        "devtoolsResize" | "devtoolsInspect" | "devtoolsPointer" | "devtoolsKey"
        | "devtoolsText" | "devtoolsClipboard" => Ok(Value::Null),
        _ => Err(format!("Unsupported macOS WebKit browser method: {method}")),
    }
}

async fn pick_at(
    tab: &Rc<RefCell<WebKitTab>>,
    x: f64,
    y: f64,
    walked: bool,
    modifiers: Value,
) -> Result<Value, String> {
    let action = if walked { "pick-current" } else { "pick" };
    let epoch = tab.borrow().document_epoch;
    let picked = read_page(tab, json!({ "x": x, "y": y }), json!(action), Value::Null, Value::Null).await?;
    let elem = picked
        .get("element")
        .filter(|v| v.is_object())
        .cloned()
        .ok_or_else(|| "No element at the requested point.".to_owned())?;
    let rect = elem.get("rect").cloned();
    let screenshot = capture_evidence(tab, rect, false).await.ok();
    let (vp, url) = {
        let mut t = tab.borrow_mut();
        if t.document_epoch != epoch {
            return Err("The page changed during selection.".into());
        }
        t.selected = vec![elem.clone()];
        let vp = t.viewport;
        let url = t.url.clone();
        (vp, url)
    };
    let modifiers = super::native_common::pick_modifiers(&modifiers);
    let additive = modifiers["shift"] == true || modifiers["alt"] == true;
    let result = json!({
        "kind": "pick",
        "element": elem,
        "label": picked["label"],
        "id": picked["id"],
        "viewport": { "width": vp.width, "height": vp.height },
        "screenshot": screenshot,
        "additive": additive,
        "modifiers": modifiers,
        "url": url,
    });
    tab.borrow().session.event("selection", result.clone());
    Ok(result)
}

async fn capture_evidence(
    tab: &Rc<RefCell<WebKitTab>>,
    rect: Option<Value>,
    remember_region: bool,
) -> Result<Value, String> {
    let (vp, doc_epoch, inspecting, visible, evidence_dir) = {
        let t = tab.borrow();
        let dir = HOST.with(|s| {
            s.borrow()
                .as_ref()
                .map(|h| h.evidence_dir.clone())
                .unwrap_or_else(|| crate::mods::app_dir().join("browser").join("evidence"))
        });
        (t.viewport, t.document_epoch, t.inspecting, t.visible, dir)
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
        read_page(tab, Value::Null, json!("scroll"), Value::Null, Value::Null)
            .await
            .ok()
    } else {
        None
    };
    let full_png = snapshot_png(tab, None, None).await?;
    let file_name = next_evidence_filename();
    let (path, width, height) =
        crop_and_save_png(full_png, vp, clip, true, evidence_dir, file_name).await?;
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

async fn refresh_geometry(tab: &Rc<RefCell<WebKitTab>>) {
    let (entries, url, vp, epoch, next) = {
        let t = tab.borrow();
        if !t.inspecting || !t.visible {
            return;
        }
        let entries = super::native_common::annotation_entries(&t.pins, &t.selected, &t.region_evidence);
        let next = super::native_common::next_pin_number(&t.pins);
        (entries, t.url.clone(), t.viewport, t.document_epoch, next)
    };
    let refreshed = read_page(
        tab,
        Value::Null,
        json!("geometry"),
        Value::Null,
        entries,
    )
    .await;
    if let Ok(val) = refreshed {
        let mut t = tab.borrow_mut();
        if !t.inspecting || !t.visible || t.document_epoch != epoch || t.url != url {
            return;
        }
        t.session.event(
            "annotations",
            json!({
                "url": url,
                "pins": val["pins"],
                "selected": val["selected"],
                "nextNumber": next,
                "viewport": { "width": vp.width, "height": vp.height },
            }),
        );
        if val["anchor"].is_object() && val["anchor"] != t.last_anchor {
            t.last_anchor = val["anchor"].clone();
            let mut anchor = t.last_anchor.clone();
            anchor["kind"] = json!("anchor");
            anchor["viewport"] = json!({ "width": vp.width, "height": vp.height });
            anchor["url"] = json!(url);
            t.session.event("selection", anchor);
        }
    }
}

async fn refresh_hover(tab: &Rc<RefCell<WebKitTab>>, direction: Option<&str>) {
    let (x, y, epoch) = {
        let t = tab.borrow();
        let Some((x, y)) = t.pointer.point else { return };
        (x, y, t.document_epoch)
    };
    let action = if direction.is_some() { "walk" } else { "hover" };
    let target = read_page(tab, json!({ "x": x, "y": y }), json!(action), json!(direction), Value::Null).await;
    let t = tab.borrow();
    if epoch != t.document_epoch || !t.visible || !t.inspecting || t.space_held {
        return;
    }
    let mut hover = target.unwrap_or(Value::Null);
    if hover["element"].is_object() {
        hover["kind"] = json!("hover");
        hover["url"] = json!(t.url);
        hover["viewport"] = json!({ "width": t.viewport.width, "height": t.viewport.height });
        t.session.event("selection", hover);
    } else {
        // Body, whitespace and removed elements have no pickable target.
        t.session.event("selection", json!({ "kind": "leave", "url": t.url }));
    }
}

async fn handle_pointer(tab: &Rc<RefCell<WebKitTab>>, params: Value) -> Result<Value, String> {
    let kind = params["kind"].as_str().unwrap_or("");
    let x = params["x"].as_f64().unwrap_or(0.0);
    let y = params["y"].as_f64().unwrap_or(0.0);
    let button = params["button"].as_str().unwrap_or("left");
    let modifiers = params["modifiers"].clone();
    let inspecting = tab.borrow().inspecting;
    if inspecting {
        match kind {
            "leave" => {
                let mut t = tab.borrow_mut();
                t.pointer = Default::default();
                let url = t.url.clone();
                t.session.event("selection", json!({ "kind": "leave", "url": url }));
                return Ok(Value::Null);
            }
            "move" => {
                let space = tab.borrow().space_held;
                if !space && tab.borrow_mut().pointer.moved(x, y) {
                    refresh_hover(tab, None).await;
                }
                return Ok(Value::Null);
            }
            "down" if button == "left" => {
                tab.borrow_mut().pointer.down(x, y, modifiers);
                return Ok(Value::Null);
            }
            "up" if button == "left" => {
                let Some((px, py, mods)) = tab.borrow_mut().pointer.up(x, y) else {
                    return Ok(Value::Null);
                };
                let walked = tab.borrow().pointer.walked;
                return pick_at(tab, px, py, walked, mods).await;
            }
            "click" => {
                return pick_at(tab, x, y, false, modifiers).await;
            }
            _ => return Ok(Value::Null),
        }
    }
    if kind == "click" {
        let js = format!(
            "(() => {{ const el = document.elementFromPoint({x}, {y}); if (el) {{ el.focus && el.focus(); el.click && el.click(); }} return 'null'; }})()"
        );
        let _ = eval_json(tab, &js).await;
    }
    Ok(Value::Null)
}

async fn handle_key(tab: &Rc<RefCell<WebKitTab>>, params: Value) -> Result<Value, String> {
    let kind = params["kind"].as_str().unwrap_or("");
    let key = params["key"].as_str().unwrap_or("").to_ascii_lowercase();
    let inspecting = tab.borrow().inspecting;
    if inspecting {
        match (kind, key.as_str()) {
            ("down", " ") | ("down", "space") => {
                let mut t = tab.borrow_mut();
                t.space_held = true;
                t.pointer = Default::default();
                t.sync_native_gestures();
            }
            ("up", " ") | ("up", "space") => {
                let mut t = tab.borrow_mut();
                t.space_held = false;
                t.sync_native_gestures();
            }
            ("down" | "press", "escape") => {
                let mut t = tab.borrow_mut();
                if !t.selected.is_empty() {
                    t.selected.clear();
                    t.session.clear_highlight();
                } else {
                    t.inspecting = false;
                    t.sync_native_gestures();
                    t.session.clear_highlight();
                    emit_tab_state(&t);
                }
            }
            ("down" | "press", "arrowup" | "arrowdown" | "up" | "down") => {
                let dir = if matches!(key.as_str(), "up" | "arrowup") { "up" } else { "down" };
                tab.borrow_mut().pointer.walked = true;
                refresh_hover(tab, Some(dir)).await;
            }
            ("down" | "press", "enter" | "return") => {
                let pt = tab.borrow().pointer.point;
                if let Some((x, y)) = pt {
                    let walked = tab.borrow().pointer.walked;
                    let _ = pick_at(tab, x, y, walked, params["modifiers"].clone()).await;
                }
            }
            _ => {}
        }
    }
    Ok(Value::Null)
}

async fn handle_clipboard(tab: &Rc<RefCell<WebKitTab>>, params: Value) -> Result<Value, String> {
    let action = params["action"].as_str().unwrap_or("");
    let text = params["text"].as_str().unwrap_or("");
    if action == "selectAll" {
        let js = format!("JSON.stringify({{ok: {SELECT_ALL_JS}}})");
        return eval_json(tab, &js).await;
    }
    if action == "paste" {
        let encoded = serde_json::to_string(text).map_err(|e| e.to_string())?;
        let js = format!(
            "(() => {{ const s = {encoded}; let doc = document, el = doc.activeElement; while (el) {{ if (el.shadowRoot && el.shadowRoot.activeElement) {{ el = el.shadowRoot.activeElement; continue; }} if (el.tagName === 'IFRAME') {{ try {{ if (el.contentDocument && el.contentDocument.activeElement) {{ doc = el.contentDocument; el = doc.activeElement; continue; }} }} catch {{}} }} break; }} if (doc.execCommand('insertText', false, s)) return JSON.stringify({{text: s}}); if (el && 'value' in el && typeof el.selectionStart === 'number') {{ el.setRangeText(s, el.selectionStart, el.selectionEnd, 'end'); el.dispatchEvent(new Event('input', {{bubbles: true}})); }} return JSON.stringify({{text: s}}); }})()"
        );
        return eval_json(tab, &js).await;
    }
    if matches!(action, "copy" | "cut") {
        let mode = serde_json::to_string(action).map_err(|e| e.to_string())?;
        let js = format!(
            "(() => {{ const mode = {mode}; let doc = document, win = window, el = doc.activeElement; while (el) {{ if (el.shadowRoot && el.shadowRoot.activeElement) {{ el = el.shadowRoot.activeElement; continue; }} if (el.tagName === 'IFRAME') {{ try {{ if (el.contentDocument && el.contentDocument.activeElement) {{ doc = el.contentDocument; win = el.contentWindow || win; el = doc.activeElement; continue; }} }} catch {{}} }} break; }} let txt = ''; if (el && 'value' in el && typeof el.selectionStart === 'number') {{ txt = String(el.value || '').slice(el.selectionStart, el.selectionEnd); }} if (!txt) txt = String(win.getSelection ? win.getSelection() : ''); try {{ doc.execCommand(mode); }} catch {{}} return JSON.stringify({{text: txt}}); }})()"
        );
        return eval_json(tab, &js).await;
    }
    Err("A valid browser clipboard action is required.".into())
}

async fn handle_emulation(tab: &Rc<RefCell<WebKitTab>>, params: Value) -> Result<Value, String> {
    let enabled = params["enabled"].as_bool().unwrap_or(false);
    let xray = params["xray"].as_bool().unwrap_or(false);
    {
        let mut t = tab.borrow_mut();
        let before = (t.emulation.enabled, t.emulation.width, t.emulation.height);
        t.set_emulation(&params);
        if before != (t.emulation.enabled, t.emulation.width, t.emulation.height) {
            t.resize_for_emulation();
        }
        t.session.event("emulation-state", params);
        emit_tab_state(&t);
    }
    let outline_mode = if enabled && xray { "on" } else { "off" };
    let _ = read_page(
        tab,
        Value::Null,
        json!("device-outline"),
        Value::Null,
        json!(outline_mode),
    )
    .await;
    Ok(json!({ "enabled": enabled }))
}

fn open_dock(tab: &Rc<RefCell<WebKitTab>>) -> Result<(), String> {
    let host_view = HOST.with(|s| s.borrow().as_ref().map(|h| h.host_view).unwrap_or(0));
    let mut t = tab.borrow_mut();
    if t.dock_webview.is_none() {
        let dock_id = NEXT_TAB_ID.fetch_add(1, Relaxed);
        let dv = NativeWebView::new(dock_id, host_view, "", true)?;
        t.dock_webview = Some(dv);
        t.dock_tab_id = Some(dock_id);
        t.last_dock_visible = false;
        t.session.dock.open.store(true, Relaxed);
        t.sync_dock_visibility();
        refresh_dock_html(&mut t, true);
    }
    Ok(())
}

fn close_dock(tab: &Rc<RefCell<WebKitTab>>) {
    let mut t = tab.borrow_mut();
    if let Some(ref dv) = t.dock_webview {
        dv.unfocus();
    }
    t.dock_webview = None;
    t.dock_tab_id = None;
    t.dock_layout = None;
    t.last_dock_visible = false;
    t.session.dock.open.store(false, Relaxed);
    let _ = t.session.frames.0.force_send(FrameUpdate::Redraw);
}

fn refresh_dock_html(tab: &mut WebKitTab, force: bool) {
    if tab.dock_webview.is_none() {
        return;
    }
    let now = Instant::now();
    if !force
        && let Some(prev) = tab.last_dock_refresh
        && now.duration_since(prev) < DOCK_REFRESH_MIN_INTERVAL
    {
        return;
    }
    tab.last_dock_refresh = Some(now);
    let Some(ref dv) = tab.dock_webview else {
        return;
    };
    let console_json = serde_json::to_string(&tab.console_records).unwrap_or_else(|_| "[]".into());
    let network_json = serde_json::to_string(&tab.network_records).unwrap_or_else(|_| "[]".into());
    let html = format!(
        r#"<!doctype html><meta charset="utf-8"><style>
        body{{margin:0;background:#14161c;color:#d6dce8;font:12px/1.45 -apple-system,BlinkMacSystemFont,monospace;padding:10px}}
        h3{{margin:10px 0 6px;font-size:11px;text-transform:uppercase;letter-spacing:.06em;color:#8c96aa}}
        .row{{padding:3px 6px;border-bottom:1px solid #232733;word-break:break-all}}
        .err{{color:#ff7b89}} .warn{{color:#f2c97d}} .ok{{color:#78d99c}}
        </style>
        <h3>Console</h3><div id="c"></div>
        <h3>Network</h3><div id="n"></div>
        <script>
        const esc=s=>String(s??'').replace(/[&<>]/g,m=>({{'&':'&amp;','<':'&lt;','>':'&gt;'}}[m]));
        const c={console_json}; const n={network_json};
        document.getElementById('c').innerHTML=c.slice(-60).map(r=>`<div class="row ${{r.level==='error'?'err':r.level==='warn'?'warn':''}}">[${{esc(r.level)}}] ${{esc(r.text)}}</div>`).join('')||'<div class="row">No console output</div>';
        document.getElementById('n').innerHTML=n.slice(-60).map(r=>`<div class="row ${{r.ok?'ok':'err'}}">${{esc(r.method)}} ${{esc(r.status)}} ${{esc(r.url)}} (${{r.duration||0}}ms)</div>`).join('')||'<div class="row">No network requests</div>';
        </script>"#
    );
    dv.load_html(&html);
}

#[cfg(test)]
mod tests {
    use super::{device_user_agent, rewrite_webkit_url};
    use gpui_macos::webview::{
        is_browser_fallback_macos_shortcut, is_kavex_macos_shortcut,
        is_pre_webview_macos_shortcut, should_return_focus_on_macos_shortcut,
    };

    #[test]
    fn macos_shortcut_bridge_preserves_web_apps_and_browser_shortcuts() {
        // Clipboard, text editing, find-in-page, and plain typing always go to WebContent first.
        assert!(!is_pre_webview_macos_shortcut("c", true, false, false, false));
        assert!(!is_pre_webview_macos_shortcut("x", true, false, false, false));
        assert!(!is_pre_webview_macos_shortcut("v", true, false, false, false));
        assert!(!is_pre_webview_macos_shortcut("v", true, true, false, false));
        assert!(!is_pre_webview_macos_shortcut("a", true, false, false, false));
        assert!(!is_pre_webview_macos_shortcut("z", true, false, false, false));
        assert!(!is_pre_webview_macos_shortcut("z", true, true, false, false));
        assert!(!is_pre_webview_macos_shortcut("f", true, false, false, false));
        assert!(!is_pre_webview_macos_shortcut(" ", false, false, false, false));

        // Canvas & web-app shortcuts must NEVER be stolen before WebContent gets keydown.
        for (key, shift) in [
            ("=", false), ("+", false), ("+", true), ("-", false), ("0", false),
            ("1", false), ("2", false), ("d", false), ("d", true),
            ("g", false), ("g", true), ("k", false), ("/", false),
            ("b", false), ("p", false), ("r", false), ("r", true),
            ("[", false), ("]", false), ("l", true),
        ] {
            assert!(
                !is_pre_webview_macos_shortcut(key, true, shift, false, false),
                "Cmd+{}{key} must reach WebContent before any fallback",
                if shift { "Shift+" } else { "" }
            );
        }

        // Standard browser shortcuts run natively on WKWebView when WebContent doesn't preventDefault.
        assert!(is_browser_fallback_macos_shortcut("=", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("+", true, true, false, false));
        assert!(is_browser_fallback_macos_shortcut("-", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("0", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("r", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("r", true, true, false, false));
        assert!(is_browser_fallback_macos_shortcut("[", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("]", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("\u{F702}", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut("\u{F703}", true, false, false, false));
        assert!(is_browser_fallback_macos_shortcut(".", true, false, false, false));
        // Cmd+F opens Kavex's find bar only once the page declines it.
        assert!(is_browser_fallback_macos_shortcut("f", true, false, false, false));
        assert!(!is_browser_fallback_macos_shortcut("f", true, true, false, false));
        assert!(!is_kavex_macos_shortcut("f", true, false, false, false));
        // Browser zoom & history shortcuts must not leak to Kavex app zoom / agent switch.
        assert!(!is_kavex_macos_shortcut("=", true, false, false, false));
        assert!(!is_kavex_macos_shortcut("-", true, false, false, false));
        assert!(!is_kavex_macos_shortcut("0", true, false, false, false));
        assert!(!is_kavex_macos_shortcut("[", true, false, false, false));
        assert!(!is_kavex_macos_shortcut("]", true, false, false, false));
        assert!(!is_kavex_macos_shortcut("k", true, false, false, false));

        // Reserved app/browser-chrome/workspace shortcuts stay Tier-1 (pre-WebContent).
        assert!(is_pre_webview_macos_shortcut("q", true, false, false, false));
        assert!(is_pre_webview_macos_shortcut("h", true, false, false, false));
        assert!(is_pre_webview_macos_shortcut("h", true, false, true, false));
        assert!(is_pre_webview_macos_shortcut(",", true, false, false, false));
        assert!(is_pre_webview_macos_shortcut("l", true, false, false, false));
        assert!(is_pre_webview_macos_shortcut("t", true, false, false, false));
        assert!(is_pre_webview_macos_shortcut("w", true, false, false, false));
        assert!(is_pre_webview_macos_shortcut("i", true, false, true, false));
        assert!(is_pre_webview_macos_shortcut("i", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("f12", false, false, false, false));
        assert!(is_pre_webview_macos_shortcut("b", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("p", true, true, false, false));
        // Cmd+Shift+T reopens a closed Browser tab, as browsers reserve it.
        assert!(is_pre_webview_macos_shortcut("T", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("[", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("{", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("]", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("}", true, true, false, false));
        assert!(is_pre_webview_macos_shortcut("[", true, false, true, false));
        assert!(is_pre_webview_macos_shortcut("]", true, false, true, false));
        assert!(is_pre_webview_macos_shortcut("1", false, false, false, true));
        assert!(is_pre_webview_macos_shortcut("\t", false, false, false, true));
        assert!(is_pre_webview_macos_shortcut("\u{0019}", false, true, false, true));

        // Fallback Kavex shortcuts still fire when WebContent does not preventDefault.
        assert!(is_kavex_macos_shortcut("d", true, true, false, false));
        assert!(is_kavex_macos_shortcut("b", true, false, false, false));
        assert!(is_kavex_macos_shortcut("p", true, false, false, false));
        assert!(is_kavex_macos_shortcut("/", true, false, false, false));
        assert!(is_kavex_macos_shortcut("?", true, true, false, false));

        // Navigation/UI shortcuts return AppKit firstResponder to GPUIView; sidebar toggle keeps focus.
        assert!(should_return_focus_on_macos_shortcut("l", true, false, false, false));
        assert!(should_return_focus_on_macos_shortcut("t", true, false, false, false));
        assert!(should_return_focus_on_macos_shortcut("w", true, false, false, false));
        // Design mode toggle keeps the page focused so an open menu on it stays open.
        assert!(!should_return_focus_on_macos_shortcut("d", true, true, false, false));
        assert!(should_return_focus_on_macos_shortcut("d", true, false, false, false));
        assert!(should_return_focus_on_macos_shortcut("]", true, false, true, false));
        assert!(should_return_focus_on_macos_shortcut("1", false, false, false, true));
        assert!(should_return_focus_on_macos_shortcut("b", true, true, false, false));
        assert!(!should_return_focus_on_macos_shortcut("b", true, false, false, false));
    }

    #[test]
    fn webkit_rewrites_wildcard_loopback_host_only() {
        assert_eq!(
            rewrite_webkit_url("http://0.0.0.0:3000/"),
            "http://127.0.0.1:3000/"
        );
        assert_eq!(
            rewrite_webkit_url("https://0.0.0.0:8443/app?a=1#b"),
            "https://127.0.0.1:8443/app?a=1#b"
        );
        assert_eq!(rewrite_webkit_url("http://0.0.0.0"), "http://127.0.0.1");
        assert_eq!(
            rewrite_webkit_url("http://0.0.0.0.example.com/"),
            "http://0.0.0.0.example.com/"
        );
        assert_eq!(
            rewrite_webkit_url("http://localhost:3000/?host=0.0.0.0"),
            "http://localhost:3000/?host=0.0.0.0"
        );
    }

    #[test]
    fn every_phone_and_tablet_preset_has_its_user_agent() {
        for (preset, part) in [
            ("iphone-16e", "(iPhone;"),
            ("iphone-17", "(iPhone;"),
            ("iphone-17-pro-max", "(iPhone;"),
            ("iphone-duo", "(iPhone;"),
            ("ipad-mini", "(iPad;"),
            ("ipad-air-11", "(iPad;"),
            ("ipad-pro-13", "(iPad;"),
            ("pixel-10", "Android"),
            ("galaxy-s25-ultra", "Android"),
        ] {
            assert!(device_user_agent(preset).is_some_and(|ua| ua.contains(part)), "{preset}");
        }
        assert_eq!(device_user_agent("none"), None);
    }
}
