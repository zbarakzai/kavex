//! HERDR: Native macOS WKWebView bridge composited behind GPUIView's transparent
//! CAMetalLayer cutout for zero-copy 60/120 Hz GPU rendering.

#![allow(non_snake_case, non_upper_case_globals, clippy::too_many_arguments)]

use block2::{Block, RcBlock};
use cocoa::{
    appkit::{NSApplication, NSEventModifierFlags, NSView, NSWindowOrderingMode},
    base::{id, nil},
    foundation::{NSAutoreleasePool, NSData, NSDictionary, NSInteger, NSPoint, NSRect, NSSize, NSString, NSUInteger},
};
use objc::{
    class,
    declare::ClassDecl,
    msg_send,
    runtime::{BOOL, Class, NO, Object, Protocol, Sel, YES},
    sel, sel_impl,
};
use objc2::runtime::AnyObject;
use parking_lot::Mutex;
use raw_window_handle::{HasWindowHandle, RawWindowHandle};
use std::{
    collections::HashMap,
    ffi::{CStr, c_char, c_void},
    ptr,
    sync::{
        Once, OnceLock,
        atomic::{AtomicU64, Ordering},
    },
};

#[cfg(feature = "test-support")]
mod test_support;

#[link(name = "WebKit", kind = "framework")]
unsafe extern "C" {
    static WKWebsiteDataTypeDiskCache: id;
    static WKWebsiteDataTypeMemoryCache: id;
}

const TAB_ID_IVAR: &str = "kavexTabId";
const HOST_VIEW_IVAR: &str = "kavexHostView";
const ALLOWS_FOCUS_IVAR: &str = "kavexAllowsFocus";
const ALLOWS_GESTURES_IVAR: &str = "kavexAllowsGestures";
const KEYS_TO_HOST_IVAR: &str = "kavexKeysToHost";
const MOD_SHORTCUTS_IVAR: &str = "kavexModShortcuts";
const DOWNLOAD_ID_IVAR: &str = "kavexDownloadId";
const DOWNLOAD_IVAR: &str = "kavexDownload";
const NS_EVENT_TYPE_SMART_MAGNIFY: u64 = 32;
const PAGE_ZOOM_LEVELS: &[f64] = &[
    0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];
const NS_BITMAP_IMAGE_FILE_TYPE_PNG: NSUInteger = 4;
const WK_USER_SCRIPT_INJECTION_TIME_AT_DOCUMENT_START: NSInteger = 0;
const WK_NAVIGATION_ACTION_POLICY_CANCEL: NSInteger = 0;
const WK_NAVIGATION_ACTION_POLICY_ALLOW: NSInteger = 1;
const WK_NAVIGATION_ACTION_POLICY_DOWNLOAD: NSInteger = 2;
const WK_NAVIGATION_RESPONSE_POLICY_CANCEL: NSInteger = 0;
const WK_NAVIGATION_RESPONSE_POLICY_ALLOW: NSInteger = 1;
const WK_NAVIGATION_RESPONSE_POLICY_DOWNLOAD: NSInteger = 2;
const NS_URL_ERROR_CANCELLED: NSInteger = -999;
const NS_URL_SESSION_AUTH_CHALLENGE_USE_CREDENTIAL: NSInteger = 0;
const NS_URL_SESSION_AUTH_CHALLENGE_PERFORM_DEFAULT_HANDLING: NSInteger = 1;
const NS_MODAL_RESPONSE_OK: NSInteger = 1;
const SAFARI_APPLICATION_UA: &str = "Version/18.3 Safari/605.1.15";

static CLASSES_INIT: Once = Once::new();
static mut WK_WEBVIEW_SUBCLASS: *const Class = ptr::null();
static mut WK_DELEGATE_CLASS: *const Class = ptr::null();
static mut WK_DOWNLOAD_DELEGATE_CLASS: *const Class = ptr::null();
static NEXT_DOWNLOAD: AtomicU64 = AtomicU64::new(1);

thread_local! {
    static SHARED_PROCESS_POOL: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static SHARED_NON_PERSISTENT_STORE: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static PREWARM_VIEW: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static HOST_MOUSE_DOWN_DEPTH: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    static WEBVIEW_CLAIMED_MOUSE_DOWN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    static CURRENT_HOST_EVENT: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
    static HOVER_HOST: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

pub(crate) fn set_current_host_event(event: id) -> usize {
    CURRENT_HOST_EVENT.with(|slot| slot.replace(event as usize))
}

pub(crate) fn restore_current_host_event(prev: usize) {
    CURRENT_HOST_EVENT.with(|slot| slot.set(prev));
}

unsafe fn current_forward_event(kind: &str) -> id {
    use cocoa::appkit::NSEventType;
    unsafe {
        // GPUI can replay a drag on a timer. NSApp.currentEvent may then be
        // an unrelated click or a stale drag from another window.
        let event = CURRENT_HOST_EVENT.with(|slot| slot.get() as id);
        if event.is_null() {
            return nil;
        }
        let ty: NSEventType = msg_send![event, type];
        let ty_raw = ty as u64;
        let ok = match kind {
            "wheel" => matches!(ty, NSEventType::NSScrollWheel),
            "magnify" => matches!(ty, NSEventType::NSEventTypeMagnify),
            "smart_magnify" => ty_raw == NS_EVENT_TYPE_SMART_MAGNIFY,
            "rotate" => matches!(ty, NSEventType::NSEventTypeRotate),
            "swipe" => matches!(ty, NSEventType::NSEventTypeSwipe),
            "begin_gesture" => matches!(ty, NSEventType::NSEventTypeBeginGesture),
            "end_gesture" => matches!(ty, NSEventType::NSEventTypeEndGesture),
            "down" => matches!(ty, NSEventType::NSLeftMouseDown | NSEventType::NSRightMouseDown | NSEventType::NSOtherMouseDown),
            "up" => matches!(ty, NSEventType::NSLeftMouseUp | NSEventType::NSRightMouseUp | NSEventType::NSOtherMouseUp),
            "move" => matches!(
                ty, NSEventType::NSMouseMoved
                    | NSEventType::NSLeftMouseDragged
                    | NSEventType::NSRightMouseDragged
                    | NSEventType::NSOtherMouseDragged
            ),
            _ => false,
        };
        if ok { event } else { nil }
    }
}

pub(crate) fn begin_host_mouse_down() {
    HOST_MOUSE_DOWN_DEPTH.with(|depth| {
        let d = depth.get();
        if d == 0 {
            WEBVIEW_CLAIMED_MOUSE_DOWN.with(|claimed| claimed.set(false));
        }
        depth.set(d.saturating_add(1));
    });
}

pub(crate) fn end_host_mouse_down() -> bool {
    HOST_MOUSE_DOWN_DEPTH.with(|depth| {
        let d = depth.get().saturating_sub(1);
        depth.set(d);
        if d == 0 {
            WEBVIEW_CLAIMED_MOUSE_DOWN.with(|claimed| claimed.replace(false))
        } else {
            WEBVIEW_CLAIMED_MOUSE_DOWN.with(|claimed| claimed.get())
        }
    })
}

fn mark_webview_claimed_mouse_down() {
    HOST_MOUSE_DOWN_DEPTH.with(|depth| {
        if depth.get() > 0 {
            WEBVIEW_CLAIMED_MOUSE_DOWN.with(|claimed| claimed.set(true));
        }
    });
}

const NS_KEY_VALUE_OBSERVING_OPTION_NEW: NSUInteger = 1;

#[derive(Debug, Clone)]
pub enum WebViewEvent {
    NavStart { tab_id: u64, url: String },
    NavCommit { tab_id: u64, url: String, title: String, can_back: bool, can_forward: bool },
    NavFinish { tab_id: u64, url: String, title: String, can_back: bool, can_forward: bool },
    NavFail { tab_id: u64, url: String, error: String },
    TitleChange { tab_id: u64, title: String },
    LoadingChange { tab_id: u64, loading: bool },
    Popup { tab_id: u64, url: String, activate: bool },
    ProcessTerminated { tab_id: u64 },
    ScriptMessage { tab_id: u64, body: String },
    Shortcut { tab_id: u64, key: &'static str },
    Dialog { tab_id: u64, kind: &'static str, message: String, default_text: Option<String> },
    DownloadStarted { tab_id: u64, id: u64, url: String, path: String, total: Option<u64> },
    DownloadProgress { id: u64, received: u64, total: Option<u64> },
    DownloadFinished { id: u64, error: Option<String> },
}

type EventSink = Box<dyn Fn(WebViewEvent) + Send + Sync>;
type PolicyCheck = Box<dyn Fn(u64, &str) -> bool + Send + Sync>;
type DownloadTarget = Box<dyn Fn(&str, &str) -> Option<String> + Send + Sync>;

static EVENT_SINK: OnceLock<Mutex<Option<EventSink>>> = OnceLock::new();
static POLICY_CHECK: OnceLock<Mutex<Option<PolicyCheck>>> = OnceLock::new();
static WEBVIEW_BY_TAB: OnceLock<Mutex<HashMap<u64, usize>>> = OnceLock::new();
static DOWNLOAD_TARGET: OnceLock<Mutex<Option<DownloadTarget>>> = OnceLock::new();

fn event_sink() -> &'static Mutex<Option<EventSink>> {
    EVENT_SINK.get_or_init(|| Mutex::new(None))
}

fn policy_check() -> &'static Mutex<Option<PolicyCheck>> {
    POLICY_CHECK.get_or_init(|| Mutex::new(None))
}

fn webview_map() -> &'static Mutex<HashMap<u64, usize>> {
    WEBVIEW_BY_TAB.get_or_init(|| Mutex::new(HashMap::new()))
}

fn emit_event(ev: WebViewEvent) {
    if let Some(cb) = event_sink().lock().as_ref() {
        cb(ev);
    }
}

pub fn set_callbacks(
    on_event: impl Fn(WebViewEvent) + Send + Sync + 'static,
    allow_nav: impl Fn(u64, &str) -> bool + Send + Sync + 'static,
) {
    *event_sink().lock() = Some(Box::new(on_event));
    *policy_check().lock() = Some(Box::new(allow_nav));
}

/// `target` names the new file a download with this suggested name and URL is
/// written to, or None to cancel it. Needs WKDownload (macOS 11.3).
pub fn set_download_target(target: impl Fn(&str, &str) -> Option<String> + Send + Sync + 'static) {
    *DOWNLOAD_TARGET.get_or_init(|| Mutex::new(None)).lock() = Some(Box::new(target));
}

fn downloads_supported() -> bool {
    Class::get("WKDownload").is_some()
}

pub fn host_ns_view(window: &gpui::Window) -> Option<usize> {
    let handle = HasWindowHandle::window_handle(window).ok()?;
    match handle.as_raw() {
        RawWindowHandle::AppKit(h) => Some(h.ns_view.as_ptr() as usize),
        _ => None,
    }
}

unsafe fn nsstring(s: &str) -> id {
    unsafe { NSString::alloc(nil).init_str(s) }
}

unsafe fn from_nsstring(obj: id) -> String {
    unsafe {
        if obj.is_null() {
            return String::new();
        }
        let cstr: *const c_char = msg_send![obj, UTF8String];
        if cstr.is_null() {
            String::new()
        } else {
            CStr::from_ptr(cstr).to_string_lossy().into_owned()
        }
    }
}

unsafe fn webview_url_string(wv: id) -> String {
    unsafe {
        let url: id = msg_send![wv, URL];
        if url.is_null() {
            return String::new();
        }
        let abs: id = msg_send![url, absoluteString];
        from_nsstring(abs)
    }
}

unsafe fn webview_title_string(wv: id) -> String {
    unsafe {
        let title: id = msg_send![wv, title];
        from_nsstring(title)
    }
}

/// Returns true for reserved app/browser-chrome shortcuts that must be handled
/// BEFORE WebContent sees `keydown` (non-overridable in Safari/Chrome or core
/// Kavex workspace navigation chords that don't collide with web apps).
pub fn is_pre_webview_macos_shortcut(
    key: &str,
    cmd: bool,
    shift: bool,
    alt: bool,
    ctrl: bool,
) -> bool {
    let first_u16 = key.chars().next().map(|c| c as u16);
    if !cmd && !ctrl && !alt {
        if key.eq_ignore_ascii_case("f12") || first_u16 == Some(0xF70F) {
            return !shift;
        }
        return false;
    }
    if ctrl && !cmd && !alt {
        if key == "\t" || first_u16 == Some(0x0019) {
            return true; // Ctrl+Tab / Ctrl+Shift+Tab
        }
        if !shift && matches!(key, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9") {
            return true; // Ctrl+1..9 space.select
        }
        return false;
    }
    if !cmd || ctrl {
        return false;
    }
    let lower = key.to_ascii_lowercase();
    if alt {
        if !shift && matches!(lower.as_str(), "i" | "h" | "[" | "]") {
            return true; // Cmd+Opt+I DevTools, Cmd+Opt+H hide others, Cmd+Opt+[/] spaces
        }
        // Cmd+Opt(+Shift)+Arrow pane navigation / swap
        if matches!(first_u16, Some(0xF700..=0xF703)) {
            return true;
        }
        return false;
    }
    if shift {
        return matches!(
            lower.as_str(),
            "b" | "i" | "p" | "t" | "w" | "[" | "{" | "]" | "}" | "\r" | "\u{0003}"
        );
    }
    matches!(lower.as_str(), "h" | "l" | "q" | "t" | "w" | ",")
}

/// Returns true for standard macOS browser shortcuts (page zoom, find, history
/// navigation, reload/stop) that run AFTER WebContent gets a chance to
/// `preventDefault()` them (so web canvases like Figma / Bloom Studio still
/// own Cmd+/-/0, Cmd+F, Cmd+Shift+R, etc.).
pub fn is_browser_fallback_macos_shortcut(
    key: &str,
    cmd: bool,
    shift: bool,
    alt: bool,
    ctrl: bool,
) -> bool {
    if !cmd || ctrl || alt {
        return false;
    }
    let first_u16 = key.chars().next().map(|c| c as u16);
    let lower = key.to_ascii_lowercase();
    // Cmd+= / Cmd++ (with or without Shift) zooms in; Cmd+- zooms out; Cmd+0 resets.
    if matches!(lower.as_str(), "=" | "+" | "-") {
        return true;
    }
    if !shift && matches!(lower.as_str(), "0" | "f") {
        return true;
    }
    // Cmd+R reload, Cmd+Shift+R hard reload.
    if lower == "r" {
        return true;
    }
    // Cmd+[ / Cmd+] and Cmd+Left / Cmd+Right back/forward, Cmd+. stop loading.
    if !shift
        && (matches!(lower.as_str(), "[" | "]" | ".")
            || matches!(first_u16, Some(0xF702 | 0xF703)))
    {
        return true;
    }
    false
}

/// Returns true for Kavex app-level shortcuts that should route to GPUI
/// (either pre-WebContent via `is_pre_webview_macos_shortcut` or as a fallback
/// after WebContent declines to `preventDefault()`). Never intercepts
/// clipboard/editing, find-in-page, or browser-native shortcuts.
pub fn is_kavex_macos_shortcut(key: &str, cmd: bool, shift: bool, alt: bool, ctrl: bool) -> bool {
    if is_pre_webview_macos_shortcut(key, cmd, shift, alt, ctrl) {
        return true;
    }
    if is_browser_fallback_macos_shortcut(key, cmd, shift, alt, ctrl) {
        return false;
    }
    if !cmd || ctrl || alt {
        return false;
    }
    let lower = key.to_ascii_lowercase();
    // Preserve native clipboard, text editing, and find-in-page in WKWebView.
    if matches!(lower.as_str(), "c" | "x" | "v" | "a" | "z" | "f") {
        return false;
    }
    if shift {
        return matches!(lower.as_str(), "d" | "g" | "l" | "/" | "?");
    }
    matches!(
        lower.as_str(),
        "b" | "d" | "g" | "n" | "p" | "/" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9"
    )
}

/// Returns true when forwarding a Kavex shortcut should immediately return
/// AppKit firstResponder to GPUIView so the resulting GPUI pane/input/palette
/// owns keyboard focus without waiting for a deferred blur.
pub fn should_return_focus_on_macos_shortcut(
    key: &str,
    cmd: bool,
    shift: bool,
    alt: bool,
    ctrl: bool,
) -> bool {
    if !is_kavex_macos_shortcut(key, cmd, shift, alt, ctrl) {
        return false;
    }
    if cmd && !ctrl && !alt && !shift && key.eq_ignore_ascii_case("b") {
        return false;
    }
    // Design mode keeps the page focused, so an open menu on the page stays open.
    if cmd && !ctrl && !alt && shift && key.eq_ignore_ascii_case("d") {
        return false;
    }
    true
}

/// Returns true if `responder` is a `KavexWKWebView` or a descendant inside one.
pub(crate) unsafe fn is_webview_responder(responder: id) -> bool {
    unsafe {
        if responder.is_null() {
            return false;
        }
        let wk_cls = WK_WEBVIEW_SUBCLASS;
        if wk_cls.is_null() {
            return false;
        }
        let is_view: BOOL = msg_send![responder, isKindOfClass: class!(NSView)];
        if is_view != YES {
            return false;
        }
        let mut cur = responder;
        while !cur.is_null() {
            let is_wk: BOOL = msg_send![cur, isKindOfClass: wk_cls];
            if is_wk == YES {
                return true;
            }
            cur = msg_send![cur, superview];
        }
        false
    }
}

/// If `responder` is a `KavexWKWebView` (or a descendant inside one, such as
/// WebKit's internal `WKContentView`), checks whether that webview is currently
/// visible and explicitly authorized to own native keyboard focus.
/// Returns `Some(host_view)` when the responder must be rejected so focus stays
/// on / returns to `GPUIView`.
pub(crate) unsafe fn denied_webview_host_view(responder: id) -> Option<id> {
    unsafe {
        if responder.is_null() {
            return None;
        }
        let wk_cls = WK_WEBVIEW_SUBCLASS;
        if wk_cls.is_null() {
            return None;
        }
        let is_view: BOOL = msg_send![responder, isKindOfClass: class!(NSView)];
        if is_view != YES {
            return None;
        }
        let mut cur = responder;
        while !cur.is_null() {
            let is_wk: BOOL = msg_send![cur, isKindOfClass: wk_cls];
            if is_wk == YES {
                let obj = &*(cur as *const Object);
                let allows: BOOL = *obj.get_ivar(ALLOWS_FOCUS_IVAR);
                let hidden: BOOL = msg_send![cur, isHiddenOrHasHiddenAncestor];
                let host_ptr: usize = *obj.get_ivar(HOST_VIEW_IVAR);
                if allows != YES || hidden == YES {
                    return (host_ptr != 0).then_some(host_ptr as id);
                }
                return None;
            }
            cur = msg_send![cur, superview];
        }
        None
    }
}

unsafe fn revoke_allows_focus_for_host(host_view_ptr: usize, except_webview: Option<id>) {
    let wvs: Vec<usize> = webview_map().lock().values().copied().collect();
    unsafe {
        for ptr in wvs {
            let wv = ptr as id;
            if wv.is_null() || except_webview.is_some_and(|keep| keep == wv) {
                continue;
            }
            let obj = &mut *(wv as *mut Object);
            let hv: usize = *obj.get_ivar(HOST_VIEW_IVAR);
            if hv == host_view_ptr {
                obj.set_ivar(ALLOWS_FOCUS_IVAR, NO);
            }
        }
    }
}

extern "C" fn wk_can_become_key_view(_this: &Object, _sel: Sel) -> BOOL {
    NO
}

extern "C" fn wk_accepts_first_responder(this: &Object, _sel: Sel) -> BOOL {
    unsafe {
        let allows: BOOL = *this.get_ivar(ALLOWS_FOCUS_IVAR);
        let this_id = this as *const Object as id;
        let hidden: BOOL = msg_send![this_id, isHiddenOrHasHiddenAncestor];
        if allows != YES || hidden == YES {
            return NO;
        }
        msg_send![super(this, class!(WKWebView)), acceptsFirstResponder]
    }
}

extern "C" fn wk_become_first_responder(this: &Object, _sel: Sel) -> BOOL {
    unsafe {
        let allows: BOOL = *this.get_ivar(ALLOWS_FOCUS_IVAR);
        let this_id = this as *const Object as id;
        let hidden: BOOL = msg_send![this_id, isHiddenOrHasHiddenAncestor];
        if allows != YES || hidden == YES {
            return NO;
        }
        msg_send![super(this, class!(WKWebView)), becomeFirstResponder]
    }
}

unsafe fn forward_kavex_shortcut(this: &Object, event: id, pre_only: bool) -> bool {
    unsafe {
        let flags: NSEventModifierFlags = msg_send![event, modifierFlags];
        let cmd = flags.contains(NSEventModifierFlags::NSCommandKeyMask);
        let shift = flags.contains(NSEventModifierFlags::NSShiftKeyMask);
        let alt = flags.contains(NSEventModifierFlags::NSAlternateKeyMask);
        let ctrl = flags.contains(NSEventModifierFlags::NSControlKeyMask);
        let chars_obj: id = msg_send![event, charactersIgnoringModifiers];
        let key = from_nsstring(chars_obj);
        let matched = if pre_only {
            is_pre_webview_macos_shortcut(&key, cmd, shift, alt, ctrl)
        } else {
            is_kavex_macos_shortcut(&key, cmd, shift, alt, ctrl)
        };
        if !matched {
            return false;
        }
        let host_ptr: usize = *this.get_ivar(HOST_VIEW_IVAR);
        if host_ptr == 0 {
            return false;
        }
        if should_return_focus_on_macos_shortcut(&key, cmd, shift, alt, ctrl) {
            return_focus_to_host(host_ptr);
        }
        let host = host_ptr as id;
        let handled: BOOL = msg_send![host, performKeyEquivalent: event];
        if handled == YES {
            return true;
        }
        let _: () = msg_send![host, keyDown: event];
        true
    }
}

unsafe fn adjust_wk_page_zoom(wv: id, delta: i32) {
    unsafe {
        let has_zoom: BOOL = msg_send![wv, respondsToSelector: sel!(setPageZoom:)];
        if has_zoom != YES {
            return;
        }
        if delta == 0 {
            let _: () = msg_send![wv, setPageZoom: 1.0f64];
            let has_mag: BOOL = msg_send![wv, respondsToSelector: sel!(setMagnification:)];
            if has_mag == YES {
                let _: () = msg_send![wv, setMagnification: 1.0f64];
            }
            return;
        }
        let cur: f64 = msg_send![wv, pageZoom];
        let next = if delta > 0 {
            PAGE_ZOOM_LEVELS
                .iter()
                .copied()
                .find(|&lvl| lvl > cur + 0.01)
                .unwrap_or(*PAGE_ZOOM_LEVELS.last().unwrap())
        } else {
            PAGE_ZOOM_LEVELS
                .iter()
                .rev()
                .copied()
                .find(|&lvl| lvl < cur - 0.01)
                .unwrap_or(PAGE_ZOOM_LEVELS[0])
        };
        let _: () = msg_send![wv, setPageZoom: next];
    }
}

// Page zoom and find of a Browser page belong to the Browser mod, which keeps zoom per host.
unsafe fn emit_shortcut(wv: id, key: &'static str, focus_host: bool) -> bool {
    let ptr = wv as usize;
    let Some(tab_id) = webview_map()
        .lock()
        .iter()
        .find_map(|(&tab, &view)| (view == ptr).then_some(tab))
    else {
        return false;
    };
    if focus_host {
        let host: usize = unsafe { *(*(wv as *const Object)).get_ivar(HOST_VIEW_IVAR) };
        return_focus_to_host(host);
    }
    emit_event(WebViewEvent::Shortcut { tab_id, key });
    true
}

unsafe fn dispatch_wk_browser_shortcut(wv: id, event: id) -> bool {
    unsafe {
        let flags: NSEventModifierFlags = msg_send![event, modifierFlags];
        let cmd = flags.contains(NSEventModifierFlags::NSCommandKeyMask);
        let shift = flags.contains(NSEventModifierFlags::NSShiftKeyMask);
        let alt = flags.contains(NSEventModifierFlags::NSAlternateKeyMask);
        let ctrl = flags.contains(NSEventModifierFlags::NSControlKeyMask);
        let chars_obj: id = msg_send![event, charactersIgnoringModifiers];
        let key = from_nsstring(chars_obj);
        if !is_browser_fallback_macos_shortcut(&key, cmd, shift, alt, ctrl) {
            return false;
        }
        let first_u16 = key.chars().next().map(|c| c as u16);
        let lower = key.to_ascii_lowercase();
        let to_mod: BOOL = *(*(wv as *const Object)).get_ivar(MOD_SHORTCUTS_IVAR);
        if to_mod == YES {
            let shortcut = match lower.as_str() {
                "=" | "+" => Some(("zoom-in", false)),
                "-" => Some(("zoom-out", false)),
                "0" if !shift => Some(("zoom-reset", false)),
                "f" if !shift => Some(("find", true)),
                _ => None,
            };
            if let Some((key, focus_host)) = shortcut {
                return emit_shortcut(wv, key, focus_host);
            }
        }
        match lower.as_str() {
            "=" | "+" => {
                adjust_wk_page_zoom(wv, 1);
                true
            }
            "-" => {
                adjust_wk_page_zoom(wv, -1);
                true
            }
            "0" if !shift => {
                adjust_wk_page_zoom(wv, 0);
                true
            }
            "r" => {
                if shift {
                    let _: id = msg_send![wv, reloadFromOrigin];
                } else {
                    let _: id = msg_send![wv, reload];
                }
                true
            }
            "[" if !shift => {
                let can: BOOL = msg_send![wv, canGoBack];
                if can == YES {
                    let _: id = msg_send![wv, goBack];
                }
                true
            }
            "]" if !shift => {
                let can: BOOL = msg_send![wv, canGoForward];
                if can == YES {
                    let _: id = msg_send![wv, goForward];
                }
                true
            }
            "." if !shift => {
                let loading: BOOL = msg_send![wv, isLoading];
                if loading == YES {
                    let _: () = msg_send![wv, stopLoading];
                }
                true
            }
            _ if !shift && first_u16 == Some(0xF702) => {
                let can: BOOL = msg_send![wv, canGoBack];
                if can == YES {
                    let _: id = msg_send![wv, goBack];
                }
                true
            }
            _ if !shift && first_u16 == Some(0xF703) => {
                let can: BOOL = msg_send![wv, canGoForward];
                if can == YES {
                    let _: id = msg_send![wv, goForward];
                }
                true
            }
            _ => false,
        }
    }
}

unsafe fn webview_owns_focus(wv: id) -> bool {
    unsafe {
        let win: id = msg_send![wv, window];
        if win.is_null() {
            return false;
        }
        let fr: id = msg_send![win, firstResponder];
        if fr.is_null() {
            return false;
        }
        if fr == wv {
            return true;
        }
        let is_view: BOOL = msg_send![fr, isKindOfClass: class!(NSView)];
        if is_view == YES {
            let is_desc: BOOL = msg_send![fr, isDescendantOf: wv];
            return is_desc == YES;
        }
        false
    }
}

unsafe fn send_wk_action(wv: id, action: Sel) -> bool {
    unsafe {
        let app = NSApplication::sharedApplication(nil);
        let win: id = msg_send![wv, window];
        if !win.is_null() {
            let fr: id = msg_send![win, firstResponder];
            if !fr.is_null() && fr != wv {
                let responds: BOOL = msg_send![fr, respondsToSelector: action];
                if responds == YES {
                    let sent: BOOL = msg_send![app, sendAction: action to: fr from: wv];
                    if sent == YES {
                        return true;
                    }
                }
            }
        }
        let responds: BOOL = msg_send![wv, respondsToSelector: action];
        if responds == YES {
            let sent: BOOL = msg_send![app, sendAction: action to: wv from: wv];
            return sent == YES;
        }
        false
    }
}

unsafe fn dispatch_wk_editing_shortcut(wv: id, event: id) -> bool {
    unsafe {
        let flags: NSEventModifierFlags = msg_send![event, modifierFlags];
        let cmd = flags.contains(NSEventModifierFlags::NSCommandKeyMask);
        let shift = flags.contains(NSEventModifierFlags::NSShiftKeyMask);
        let alt = flags.contains(NSEventModifierFlags::NSAlternateKeyMask);
        let ctrl = flags.contains(NSEventModifierFlags::NSControlKeyMask);
        if !(cmd && !ctrl && !alt) {
            return false;
        }
        let chars_obj: id = msg_send![event, charactersIgnoringModifiers];
        let lower = from_nsstring(chars_obj).to_ascii_lowercase();
        match (shift, lower.as_str()) {
            (false, "a") => send_wk_action(wv, sel!(selectAll:)),
            (false, "c") => send_wk_action(wv, sel!(copy:)),
            (false, "x") => send_wk_action(wv, sel!(cut:)),
            (false, "v") => send_wk_action(wv, sel!(paste:)),
            (true, "v") => {
                send_wk_action(wv, sel!(pasteAsPlainText:))
                    || send_wk_action(wv, sel!(paste:))
            }
            (false, "z") => {
                let um: id = msg_send![wv, undoManager];
                if !um.is_null() {
                    let can_undo: BOOL = msg_send![um, canUndo];
                    if can_undo == YES {
                        let _: () = msg_send![um, undo];
                    }
                }
                true
            }
            (true, "z") => {
                let um: id = msg_send![wv, undoManager];
                if !um.is_null() {
                    let can_redo: BOOL = msg_send![um, canRedo];
                    if can_redo == YES {
                        let _: () = msg_send![um, redo];
                    }
                }
                true
            }
            _ => false,
        }
    }
}

extern "C" fn wk_perform_key_equivalent(this: &Object, _sel: Sel, event: id) -> BOOL {
    unsafe {
        let this_id = this as *const Object as id;
        // Only handle key equivalents for the WKWebView that actually owns keyboard
        // focus, so hidden or unfocused tabs never steal Cmd+A/C/V/L/R from GPUI.
        if !webview_owns_focus(this_id) {
            return NO;
        }
        if let Some(host) = keys_host(this) {
            return msg_send![host, performKeyEquivalent: event];
        }
        // Only intercept reserved app/browser-chrome shortcuts before WebContent;
        // everything else goes to the web page first so canvas/app shortcuts win.
        if forward_kavex_shortcut(this, event, true) {
            return YES;
        }
        // Let WKWebView forward the key equivalent to WebContent first so pages
        // with custom keydown preventDefault() handlers still win. If WebKit
        // declines synchronously, run editing, browser, or fallback Kavex handlers.
        let handled: BOOL = msg_send![super(this, class!(WKWebView)), performKeyEquivalent: event];
        if handled == YES {
            return YES;
        }
        if dispatch_wk_editing_shortcut(this_id, event)
            || dispatch_wk_browser_shortcut(this_id, event)
            || forward_kavex_shortcut(this, event, false)
        {
            return YES;
        }
        NO
    }
}

unsafe fn keys_host(this: &Object) -> Option<id> {
    unsafe {
        let on: BOOL = *this.get_ivar(KEYS_TO_HOST_IVAR);
        let host: usize = *this.get_ivar(HOST_VIEW_IVAR);
        (on == YES && host != 0).then_some(host as id)
    }
}

extern "C" fn wk_key_up(this: &Object, _sel: Sel, event: id) {
    unsafe {
        if let Some(host) = keys_host(this) {
            let _: () = msg_send![host, keyUp: event];
        } else {
            let _: () = msg_send![super(this, class!(WKWebView)), keyUp: event];
        }
    }
}

extern "C" fn wk_flags_changed(this: &Object, _sel: Sel, event: id) {
    unsafe {
        if let Some(host) = keys_host(this) {
            let _: () = msg_send![host, flagsChanged: event];
        } else {
            let _: () = msg_send![super(this, class!(WKWebView)), flagsChanged: event];
        }
    }
}

extern "C" fn wk_key_down(this: &Object, _sel: Sel, event: id) {
    unsafe {
        if let Some(host) = keys_host(this) {
            let _: () = msg_send![host, keyDown: event];
            return;
        }
        let this_id = this as *const Object as id;
        // Non-Cmd reserved shortcuts (F12, Ctrl+Tab, Ctrl+1..9) arrive directly
        // at keyDown:. Cmd shortcuts arrive here only AFTER WebContent received
        // keydown via performKeyEquivalent: and declined to preventDefault(),
        // so we can safely run native editing, browser zoom/navigation, or
        // Kavex fallback shortcuts without ever stealing keys from web apps.
        if webview_owns_focus(this_id) {
            let flags: NSEventModifierFlags = msg_send![event, modifierFlags];
            let cmd = flags.contains(NSEventModifierFlags::NSCommandKeyMask);
            if !cmd && forward_kavex_shortcut(this, event, true) {
                return;
            }
            if dispatch_wk_editing_shortcut(this_id, event) {
                return;
            }
            if dispatch_wk_browser_shortcut(this_id, event) {
                return;
            }
            if cmd && forward_kavex_shortcut(this, event, false) {
                return;
            }
        }
        let _: () = msg_send![super(this, class!(WKWebView)), keyDown: event];
    }
}

fn is_loopback_host(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h == "localhost"
        || h == "127.0.0.1"
        || h == "::1"
        || h == "[::1]"
        || h.ends_with(".localhost")
}

unsafe fn failing_url_from_error(error: id) -> String {
    unsafe {
        if error.is_null() {
            return String::new();
        }
        let user_info: id = msg_send![error, userInfo];
        if user_info.is_null() {
            return String::new();
        }
        let str_key = nsstring("NSErrorFailingURLStringKey");
        let val: id = msg_send![user_info, objectForKey: str_key];
        let _: () = msg_send![str_key, release];
        if !val.is_null() {
            let s = from_nsstring(val);
            if !s.is_empty() {
                return s;
            }
        }
        let url_key = nsstring("NSErrorFailingURLKey");
        let url_obj: id = msg_send![user_info, objectForKey: url_key];
        let _: () = msg_send![url_key, release];
        if !url_obj.is_null() {
            let abs: id = msg_send![url_obj, absoluteString];
            return from_nsstring(abs);
        }
        String::new()
    }
}

extern "C" fn delegate_decide_policy(
    this: &Object,
    _sel: Sel,
    _webview: id,
    navigation_action: id,
    decision_handler: *const c_void,
) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let request: id = msg_send![navigation_action, request];
        let url_obj: id = msg_send![request, URL];
        let abs: id = if !url_obj.is_null() {
            msg_send![url_obj, absoluteString]
        } else {
            nil
        };
        let url = from_nsstring(abs);
        let target_frame: id = msg_send![navigation_action, targetFrame];
        let is_main = if target_frame.is_null() {
            true
        } else {
            let main: BOOL = msg_send![target_frame, isMainFrame];
            main == YES
        };
        let responds: BOOL =
            msg_send![navigation_action, respondsToSelector: sel!(shouldPerformDownload)];
        let download = responds == YES && downloads_supported() && {
            let wanted: BOOL = msg_send![navigation_action, shouldPerformDownload];
            wanted == YES
        };
        // A download isn't a navigation: it's allowed while an agent drives the page, as on the
        // other engines, but only from the web.
        let allow = if download {
            ["http:", "https:", "blob:", "data:"].iter().any(|scheme| url.starts_with(scheme))
        } else if !is_main {
            true
        } else if let Some(check) = policy_check().lock().as_ref() {
            check(tab_id, &url)
        } else {
            true
        };
        let policy = if !allow {
            WK_NAVIGATION_ACTION_POLICY_CANCEL
        } else if download {
            WK_NAVIGATION_ACTION_POLICY_DOWNLOAD
        } else {
            WK_NAVIGATION_ACTION_POLICY_ALLOW
        };
        if !decision_handler.is_null() {
            let block = &*(decision_handler as *const Block<dyn Fn(NSInteger)>);
            block.call((policy,));
        }
    }
}

/// A response the page can't show, or one the server sends as an attachment, downloads.
extern "C" fn delegate_decide_response(
    _this: &Object,
    _sel: Sel,
    _webview: id,
    navigation_response: id,
    decision_handler: *const c_void,
) {
    unsafe {
        if decision_handler.is_null() {
            return;
        }
        let can_show: BOOL = msg_send![navigation_response, canShowMIMEType];
        let response: id = msg_send![navigation_response, response];
        let policy = if downloads_supported() && (can_show == NO || is_attachment(response)) {
            WK_NAVIGATION_RESPONSE_POLICY_DOWNLOAD
        } else if can_show == YES {
            WK_NAVIGATION_RESPONSE_POLICY_ALLOW
        } else {
            WK_NAVIGATION_RESPONSE_POLICY_CANCEL
        };
        let block = &*(decision_handler as *const Block<dyn Fn(NSInteger)>);
        block.call((policy,));
    }
}

unsafe fn is_attachment(response: id) -> bool {
    unsafe {
        if response.is_null() {
            return false;
        }
        let http: BOOL = msg_send![response, isKindOfClass: class!(NSHTTPURLResponse)];
        if http != YES {
            return false;
        }
        let key = nsstring("Content-Disposition");
        let value: id = msg_send![response, valueForHTTPHeaderField: key];
        let _: () = msg_send![key, release];
        from_nsstring(value)
            .split(';')
            .next()
            .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("attachment"))
    }
}

/// WKDownload holds its delegate weakly: each download's own delegate keeps
/// itself and the download until it ends.
extern "C" fn delegate_did_become_download(
    this: &Object,
    _sel: Sel,
    _webview: id,
    _source: id,
    download: id,
) {
    unsafe {
        let class = WK_DOWNLOAD_DELEGATE_CLASS;
        if download.is_null() || class.is_null() {
            return;
        }
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let delegate: id = msg_send![class, new];
        let download: id = msg_send![download, retain];
        (*delegate).set_ivar(TAB_ID_IVAR, tab_id);
        (*delegate).set_ivar(DOWNLOAD_ID_IVAR, 0u64);
        (*delegate).set_ivar(DOWNLOAD_IVAR, download as usize);
        let _: () = msg_send![download, setDelegate: delegate];
    }
}

extern "C" fn download_decide_destination(
    this: &Object,
    _sel: Sel,
    download: id,
    response: id,
    suggested: id,
    completion_handler: *const c_void,
) {
    unsafe {
        if completion_handler.is_null() {
            return;
        }
        let block = &*(completion_handler as *const Block<dyn Fn(*mut AnyObject)>);
        let name = from_nsstring(suggested);
        let request: id = msg_send![download, originalRequest];
        let url_obj: id = if request.is_null() { nil } else { msg_send![request, URL] };
        let url = if url_obj.is_null() {
            String::new()
        } else {
            let abs: id = msg_send![url_obj, absoluteString];
            from_nsstring(abs)
        };
        let path = DOWNLOAD_TARGET
            .get()
            .and_then(|target| target.lock().as_ref().and_then(|target| target(&name, &url)));
        let Some(path) = path else {
            block.call((nil as *mut AnyObject,));
            return;
        };
        let number = NEXT_DOWNLOAD.fetch_add(1, Ordering::Relaxed);
        let this_mut = this as *const Object as *mut Object;
        (*this_mut).set_ivar(DOWNLOAD_ID_IVAR, number);
        let expected: i64 = if response.is_null() { -1 } else { msg_send![response, expectedContentLength] };
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        emit_event(WebViewEvent::DownloadStarted {
            tab_id,
            id: number,
            url,
            path: path.clone(),
            total: u64::try_from(expected).ok(),
        });
        let progress: id = msg_send![download, progress];
        if !progress.is_null() {
            let key = nsstring("completedUnitCount");
            let observer = this as *const Object as id;
            let _: () = msg_send![progress, addObserver: observer forKeyPath: key options: NS_KEY_VALUE_OBSERVING_OPTION_NEW context: ptr::null_mut::<c_void>()];
            let _: () = msg_send![key, release];
        }
        let path_obj = nsstring(&path);
        let file_url: id = msg_send![class!(NSURL), fileURLWithPath: path_obj];
        let _: () = msg_send![path_obj, release];
        block.call((file_url as *mut AnyObject,));
    }
}

extern "C" fn download_observe_progress(
    this: &Object,
    _sel: Sel,
    _key_path: id,
    object: id,
    _change: id,
    _context: *mut c_void,
) {
    unsafe {
        let number: u64 = *this.get_ivar(DOWNLOAD_ID_IVAR);
        if number == 0 || object.is_null() {
            return;
        }
        let received: i64 = msg_send![object, completedUnitCount];
        let total: i64 = msg_send![object, totalUnitCount];
        emit_event(WebViewEvent::DownloadProgress {
            id: number,
            received: received.max(0) as u64,
            total: u64::try_from(total).ok().filter(|&total| total > 0),
        });
    }
}

extern "C" fn download_did_finish(this: &Object, _sel: Sel, _download: id) {
    unsafe { end_download(this, None) };
}

extern "C" fn download_did_fail(this: &Object, _sel: Sel, _download: id, error: id, _resume: id) {
    unsafe {
        let message = if error.is_null() {
            "Download failed".to_owned()
        } else {
            let code: NSInteger = msg_send![error, code];
            let desc: id = msg_send![error, localizedDescription];
            let text = from_nsstring(desc);
            if code == NS_URL_ERROR_CANCELLED {
                "Canceled".to_owned()
            } else if text.is_empty() {
                "Download failed".to_owned()
            } else {
                text
            }
        };
        end_download(this, Some(message));
    }
}

unsafe fn end_download(this: &Object, error: Option<String>) {
    unsafe {
        let download = *this.get_ivar::<usize>(DOWNLOAD_IVAR) as id;
        if download.is_null() {
            return;
        }
        let this_mut = this as *const Object as *mut Object;
        (*this_mut).set_ivar(DOWNLOAD_IVAR, 0usize);
        let number: u64 = *this.get_ivar(DOWNLOAD_ID_IVAR);
        if number != 0 {
            let progress: id = msg_send![download, progress];
            if !progress.is_null() {
                let key = nsstring("completedUnitCount");
                let observer = this_mut as id;
                let _: () = msg_send![progress, removeObserver: observer forKeyPath: key];
                let _: () = msg_send![key, release];
            }
            emit_event(WebViewEvent::DownloadFinished { id: number, error });
        }
        let _: () = msg_send![download, setDelegate: nil];
        let _: () = msg_send![download, release];
        let _: id = msg_send![this, autorelease];
    }
}

extern "C" fn delegate_auth_challenge(
    _this: &Object,
    _sel: Sel,
    _webview: id,
    challenge: id,
    completion_handler: *const c_void,
) {
    unsafe {
        if completion_handler.is_null() {
            return;
        }
        let block = &*(completion_handler as *const Block<dyn Fn(NSInteger, *mut AnyObject)>);
        if !challenge.is_null() {
            let space: id = msg_send![challenge, protectionSpace];
            if !space.is_null() {
                let method_obj: id = msg_send![space, authenticationMethod];
                let method = from_nsstring(method_obj);
                if method == "NSURLAuthenticationMethodServerTrust" {
                    let host_obj: id = msg_send![space, host];
                    let host = from_nsstring(host_obj);
                    if is_loopback_host(&host) {
                        let trust: *const c_void = msg_send![space, serverTrust];
                        if !trust.is_null() {
                            let cred: id = msg_send![class!(NSURLCredential), credentialForTrust: trust];
                            if !cred.is_null() {
                                block.call((
                                    NS_URL_SESSION_AUTH_CHALLENGE_USE_CREDENTIAL,
                                    cred as *mut AnyObject,
                                ));
                                return;
                            }
                        }
                    }
                }
            }
        }
        block.call((
            NS_URL_SESSION_AUTH_CHALLENGE_PERFORM_DEFAULT_HANDLING,
            ptr::null_mut(),
        ));
    }
}

extern "C" fn delegate_did_start(this: &Object, _sel: Sel, webview: id, _nav: id) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let url = webview_url_string(webview);
        emit_event(WebViewEvent::NavStart { tab_id, url });
    }
}

extern "C" fn delegate_did_commit(this: &Object, _sel: Sel, webview: id, _nav: id) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let url = webview_url_string(webview);
        let title = webview_title_string(webview);
        let can_back: BOOL = msg_send![webview, canGoBack];
        let can_forward: BOOL = msg_send![webview, canGoForward];
        emit_event(WebViewEvent::NavCommit {
            tab_id,
            url,
            title,
            can_back: can_back == YES,
            can_forward: can_forward == YES,
        });
    }
}

extern "C" fn delegate_did_finish(this: &Object, _sel: Sel, webview: id, _nav: id) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let url = webview_url_string(webview);
        let title = webview_title_string(webview);
        let can_back: BOOL = msg_send![webview, canGoBack];
        let can_forward: BOOL = msg_send![webview, canGoForward];
        emit_event(WebViewEvent::NavFinish {
            tab_id,
            url,
            title,
            can_back: can_back == YES,
            can_forward: can_forward == YES,
        });
    }
}

extern "C" fn delegate_did_fail(this: &Object, _sel: Sel, webview: id, _nav: id, error: id) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        if !error.is_null() {
            let code: NSInteger = msg_send![error, code];
            // NSURLErrorCancelled (-999) or WebKitFrameLoadInterruptedByPolicyChange (102)
            if code == -999 || code == 102 {
                return;
            }
        }
        let failing = failing_url_from_error(error);
        let url = if !failing.is_empty() {
            failing
        } else {
            webview_url_string(webview)
        };
        let desc: id = if !error.is_null() {
            msg_send![error, localizedDescription]
        } else {
            nil
        };
        let err_str = from_nsstring(desc);
        emit_event(WebViewEvent::NavFail {
            tab_id,
            url,
            error: if err_str.is_empty() {
                "Navigation failed".into()
            } else {
                err_str
            },
        });
    }
}

extern "C" fn delegate_process_terminated(this: &Object, _sel: Sel, _webview: id) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        emit_event(WebViewEvent::ProcessTerminated { tab_id });
    }
}

extern "C" fn delegate_create_webview(
    this: &Object,
    _sel: Sel,
    _webview: id,
    _config: id,
    navigation_action: id,
    _features: id,
) -> id {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let request: id = msg_send![navigation_action, request];
        let url_obj: id = msg_send![request, URL];
        let abs: id = if !url_obj.is_null() {
            msg_send![url_obj, absoluteString]
        } else {
            nil
        };
        let flags: NSEventModifierFlags = msg_send![navigation_action, modifierFlags];
        let activate = !flags.contains(NSEventModifierFlags::NSCommandKeyMask);
        let url = from_nsstring(abs);
        if !url.is_empty() {
            emit_event(WebViewEvent::Popup { tab_id, url, activate });
        }
        nil
    }
}

// HERDR: page dialogs wait for Kavex's own UI or an agent instead of a modal
// NSAlert, which froze the whole app (and any agent action) until answered.
enum PendingDialog {
    Alert(RcBlock<dyn Fn()>),
    Confirm(RcBlock<dyn Fn(objc2::runtime::Bool)>),
    Prompt(RcBlock<dyn Fn(*mut AnyObject)>),
}

impl PendingDialog {
    fn answer(self, accept: bool, text: Option<&str>) {
        match self {
            Self::Alert(block) => block.call(()),
            Self::Confirm(block) => block.call((objc2::runtime::Bool::new(accept),)),
            Self::Prompt(block) => unsafe {
                let result = if accept { nsstring(text.unwrap_or_default()) } else { nil };
                block.call((result as *mut AnyObject,));
                if !result.is_null() {
                    let _: () = msg_send![result, release];
                }
            },
        }
    }
}

thread_local! {
    static DIALOGS: std::cell::RefCell<HashMap<u64, PendingDialog>> = Default::default();
}

unsafe fn hold_dialog(this: &Object, kind: &'static str, message: id, default_text: id, pending: Option<PendingDialog>) {
    let Some(pending) = pending else { return };
    let tab_id: u64 = unsafe { *this.get_ivar(TAB_ID_IVAR) };
    // A page waits on one dialog at a time; a second one (another frame) is dismissed.
    if DIALOGS.with_borrow(|dialogs| dialogs.contains_key(&tab_id)) {
        return pending.answer(false, None);
    }
    DIALOGS.with_borrow_mut(|dialogs| dialogs.insert(tab_id, pending));
    let default_text = (kind == "prompt").then(|| unsafe { from_nsstring(default_text) });
    emit_event(WebViewEvent::Dialog { tab_id, kind, message: unsafe { from_nsstring(message) }, default_text });
}

extern "C" fn delegate_js_alert(
    this: &Object,
    _sel: Sel,
    _webview: id,
    message: id,
    _frame: id,
    completion_handler: *const c_void,
) {
    unsafe {
        let block = RcBlock::copy(completion_handler as *mut Block<dyn Fn()>);
        hold_dialog(this, "alert", message, nil, block.map(PendingDialog::Alert));
    }
}

extern "C" fn delegate_js_confirm(
    this: &Object,
    _sel: Sel,
    _webview: id,
    message: id,
    _frame: id,
    completion_handler: *const c_void,
) {
    unsafe {
        let block = RcBlock::copy(completion_handler as *mut Block<dyn Fn(objc2::runtime::Bool)>);
        hold_dialog(this, "confirm", message, nil, block.map(PendingDialog::Confirm));
    }
}

// The private WKUIDelegate method for "Leave this page?"; without it WebKit leaves silently.
extern "C" fn delegate_before_unload(
    this: &Object,
    _sel: Sel,
    _webview: id,
    message: id,
    _frame: id,
    completion_handler: *const c_void,
) {
    unsafe {
        let block = RcBlock::copy(completion_handler as *mut Block<dyn Fn(objc2::runtime::Bool)>);
        hold_dialog(this, "beforeunload", message, nil, block.map(PendingDialog::Confirm));
    }
}

extern "C" fn delegate_js_prompt(
    this: &Object,
    _sel: Sel,
    _webview: id,
    prompt: id,
    default_text: id,
    _frame: id,
    completion_handler: *const c_void,
) {
    unsafe {
        let block = RcBlock::copy(completion_handler as *mut Block<dyn Fn(*mut AnyObject)>);
        hold_dialog(this, "prompt", prompt, default_text, block.map(PendingDialog::Prompt));
    }
}

extern "C" fn delegate_open_panel(
    _this: &Object,
    _sel: Sel,
    _webview: id,
    parameters: id,
    _frame: id,
    completion_handler: *const c_void,
) {
    unsafe {
        if completion_handler.is_null() {
            return;
        }
        let pool = NSAutoreleasePool::new(nil);
        let panel: id = msg_send![class!(NSOpenPanel), openPanel];
        let allows_multiple: BOOL = if !parameters.is_null() {
            msg_send![parameters, allowsMultipleSelection]
        } else {
            NO
        };
        let allows_dirs: BOOL = if !parameters.is_null() {
            let responds: BOOL = msg_send![parameters, respondsToSelector: sel!(allowsDirectories)];
            if responds == YES {
                msg_send![parameters, allowsDirectories]
            } else {
                NO
            }
        } else {
            NO
        };
        let _: () = msg_send![panel, setAllowsMultipleSelection: allows_multiple];
        let _: () = msg_send![panel, setCanChooseFiles: YES];
        let _: () = msg_send![panel, setCanChooseDirectories: allows_dirs];
        let resp: NSInteger = msg_send![panel, runModal];
        let urls: id = if resp == NS_MODAL_RESPONSE_OK {
            let list: id = msg_send![panel, URLs];
            msg_send![list, retain]
        } else {
            nil
        };
        pool.drain();
        let block = &*(completion_handler as *const Block<dyn Fn(*mut AnyObject)>);
        block.call((urls as *mut AnyObject,));
        if !urls.is_null() {
            let _: () = msg_send![urls, release];
        }
    }
}

extern "C" fn delegate_observe_value(
    this: &Object,
    _sel: Sel,
    key_path: id,
    object: id,
    _change: id,
    _context: *mut c_void,
) {
    unsafe {
        if object.is_null() {
            return;
        }
        let key = from_nsstring(key_path);
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        if key == "title" {
            let title = webview_title_string(object);
            emit_event(WebViewEvent::TitleChange { tab_id, title });
        } else if key == "loading" {
            let loading: BOOL = msg_send![object, isLoading];
            emit_event(WebViewEvent::LoadingChange {
                tab_id,
                loading: loading == YES,
            });
        }
    }
}

extern "C" fn delegate_script_message(this: &Object, _sel: Sel, _ucc: id, message: id) {
    unsafe {
        let tab_id: u64 = *this.get_ivar(TAB_ID_IVAR);
        let body: id = msg_send![message, body];
        let text = if !body.is_null() {
            let is_str: BOOL = msg_send![body, isKindOfClass: class!(NSString)];
            if is_str == YES {
                from_nsstring(body)
            } else {
                let desc: id = msg_send![body, description];
                from_nsstring(desc)
            }
        } else {
            String::new()
        };
        emit_event(WebViewEvent::ScriptMessage { tab_id, body: text });
    }
}

fn ensure_classes() {
    CLASSES_INIT.call_once(|| unsafe {
        let wk_super = class!(WKWebView);
        let mut wv_decl = ClassDecl::new("KavexWKWebView", wk_super)
            .expect("register KavexWKWebView");
        wv_decl.add_ivar::<usize>(HOST_VIEW_IVAR);
        wv_decl.add_ivar::<BOOL>(ALLOWS_FOCUS_IVAR);
        wv_decl.add_ivar::<BOOL>(ALLOWS_GESTURES_IVAR);
        wv_decl.add_ivar::<BOOL>(KEYS_TO_HOST_IVAR);
        wv_decl.add_ivar::<BOOL>(MOD_SHORTCUTS_IVAR);
        wv_decl.add_method(
            sel!(canBecomeKeyView),
            wk_can_become_key_view as extern "C" fn(&Object, Sel) -> BOOL,
        );
        wv_decl.add_method(
            sel!(acceptsFirstResponder),
            wk_accepts_first_responder as extern "C" fn(&Object, Sel) -> BOOL,
        );
        wv_decl.add_method(
            sel!(becomeFirstResponder),
            wk_become_first_responder as extern "C" fn(&Object, Sel) -> BOOL,
        );
        wv_decl.add_method(
            sel!(performKeyEquivalent:),
            wk_perform_key_equivalent as extern "C" fn(&Object, Sel, id) -> BOOL,
        );
        wv_decl.add_method(
            sel!(keyDown:),
            wk_key_down as extern "C" fn(&Object, Sel, id),
        );
        wv_decl.add_method(
            sel!(keyUp:),
            wk_key_up as extern "C" fn(&Object, Sel, id),
        );
        wv_decl.add_method(
            sel!(flagsChanged:),
            wk_flags_changed as extern "C" fn(&Object, Sel, id),
        );
        WK_WEBVIEW_SUBCLASS = wv_decl.register();

        let mut del_decl = ClassDecl::new("KavexWKDelegate", class!(NSObject))
            .expect("register KavexWKDelegate");
        del_decl.add_ivar::<u64>(TAB_ID_IVAR);
        if let Some(proto) = Protocol::get("WKNavigationDelegate") {
            del_decl.add_protocol(proto);
        }
        if let Some(proto) = Protocol::get("WKUIDelegate") {
            del_decl.add_protocol(proto);
        }
        if let Some(proto) = Protocol::get("WKScriptMessageHandler") {
            del_decl.add_protocol(proto);
        }
        del_decl.add_method(
            sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
            delegate_decide_policy as extern "C" fn(&Object, Sel, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(webView:decidePolicyForNavigationResponse:decisionHandler:),
            delegate_decide_response as extern "C" fn(&Object, Sel, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(webView:navigationAction:didBecomeDownload:),
            delegate_did_become_download as extern "C" fn(&Object, Sel, id, id, id),
        );
        del_decl.add_method(
            sel!(webView:navigationResponse:didBecomeDownload:),
            delegate_did_become_download as extern "C" fn(&Object, Sel, id, id, id),
        );
        del_decl.add_method(
            sel!(webView:didReceiveAuthenticationChallenge:completionHandler:),
            delegate_auth_challenge as extern "C" fn(&Object, Sel, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(webView:didStartProvisionalNavigation:),
            delegate_did_start as extern "C" fn(&Object, Sel, id, id),
        );
        del_decl.add_method(
            sel!(webView:didCommitNavigation:),
            delegate_did_commit as extern "C" fn(&Object, Sel, id, id),
        );
        del_decl.add_method(
            sel!(webView:didFinishNavigation:),
            delegate_did_finish as extern "C" fn(&Object, Sel, id, id),
        );
        del_decl.add_method(
            sel!(webView:didFailProvisionalNavigation:withError:),
            delegate_did_fail as extern "C" fn(&Object, Sel, id, id, id),
        );
        del_decl.add_method(
            sel!(webView:didFailNavigation:withError:),
            delegate_did_fail as extern "C" fn(&Object, Sel, id, id, id),
        );
        del_decl.add_method(
            sel!(webViewWebContentProcessDidTerminate:),
            delegate_process_terminated as extern "C" fn(&Object, Sel, id),
        );
        del_decl.add_method(
            sel!(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:),
            delegate_create_webview as extern "C" fn(&Object, Sel, id, id, id, id) -> id,
        );
        del_decl.add_method(
            sel!(webView:runJavaScriptAlertPanelWithMessage:initiatedByFrame:completionHandler:),
            delegate_js_alert as extern "C" fn(&Object, Sel, id, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(webView:runJavaScriptConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
            delegate_js_confirm as extern "C" fn(&Object, Sel, id, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(webView:runJavaScriptTextInputPanelWithPrompt:defaultText:initiatedByFrame:completionHandler:),
            delegate_js_prompt as extern "C" fn(&Object, Sel, id, id, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(_webView:runBeforeUnloadConfirmPanelWithMessage:initiatedByFrame:completionHandler:),
            delegate_before_unload as extern "C" fn(&Object, Sel, id, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(webView:runOpenPanelWithParameters:initiatedByFrame:completionHandler:),
            delegate_open_panel as extern "C" fn(&Object, Sel, id, id, id, *const c_void),
        );
        del_decl.add_method(
            sel!(userContentController:didReceiveScriptMessage:),
            delegate_script_message as extern "C" fn(&Object, Sel, id, id),
        );
        del_decl.add_method(
            sel!(observeValueForKeyPath:ofObject:change:context:),
            delegate_observe_value as extern "C" fn(&Object, Sel, id, id, id, *mut c_void),
        );
        WK_DELEGATE_CLASS = del_decl.register();

        if downloads_supported() {
            let mut dl_decl = ClassDecl::new("KavexWKDownloadDelegate", class!(NSObject))
                .expect("register KavexWKDownloadDelegate");
            dl_decl.add_ivar::<u64>(TAB_ID_IVAR);
            dl_decl.add_ivar::<u64>(DOWNLOAD_ID_IVAR);
            dl_decl.add_ivar::<usize>(DOWNLOAD_IVAR);
            if let Some(proto) = Protocol::get("WKDownloadDelegate") {
                dl_decl.add_protocol(proto);
            }
            dl_decl.add_method(
                sel!(download:decideDestinationUsingResponse:suggestedFilename:completionHandler:),
                download_decide_destination as extern "C" fn(&Object, Sel, id, id, id, *const c_void),
            );
            dl_decl.add_method(
                sel!(downloadDidFinish:),
                download_did_finish as extern "C" fn(&Object, Sel, id),
            );
            dl_decl.add_method(
                sel!(download:didFailWithError:resumeData:),
                download_did_fail as extern "C" fn(&Object, Sel, id, id, id),
            );
            dl_decl.add_method(
                sel!(observeValueForKeyPath:ofObject:change:context:),
                download_observe_progress as extern "C" fn(&Object, Sel, id, id, id, *mut c_void),
            );
            WK_DOWNLOAD_DELEGATE_CLASS = dl_decl.register();
        }
    });
}

unsafe fn shared_process_pool() -> id {
    SHARED_PROCESS_POOL.with(|slot| {
        let existing = slot.get();
        if existing != 0 {
            return existing as id;
        }
        unsafe {
            let pool_obj: id = msg_send![class!(WKProcessPool), alloc];
            let pool_obj: id = msg_send![pool_obj, init];
            slot.set(pool_obj as usize);
            pool_obj
        }
    })
}

unsafe fn shared_data_store(non_persistent: bool) -> id {
    if !non_persistent {
        return unsafe { msg_send![class!(WKWebsiteDataStore), defaultDataStore] };
    }
    SHARED_NON_PERSISTENT_STORE.with(|slot| {
        let existing = slot.get();
        if existing != 0 {
            return existing as id;
        }
        unsafe {
            let store: id = msg_send![class!(WKWebsiteDataStore), nonPersistentDataStore];
            let store: id = msg_send![store, retain];
            slot.set(store as usize);
            store
        }
    })
}

/// HERDR: Removes website data from the store the previews use: the disk and memory
/// caches, or every other type (cookies, storage, service workers). Main thread only.
pub fn clear_website_data(non_persistent: bool, cache: bool, done: impl FnOnce() + 'static) {
    let done = std::cell::RefCell::new(Some(done));
    let block = RcBlock::new(move || {
        if let Some(done) = done.borrow_mut().take() {
            done();
        }
    });
    unsafe {
        let pool = NSAutoreleasePool::new(nil);
        let caches: id = msg_send![class!(NSMutableSet), set];
        let _: () = msg_send![caches, addObject: WKWebsiteDataTypeDiskCache];
        let _: () = msg_send![caches, addObject: WKWebsiteDataTypeMemoryCache];
        let types: id = if cache {
            caches
        } else {
            let all: id = msg_send![class!(WKWebsiteDataStore), allWebsiteDataTypes];
            let rest: id = msg_send![all, mutableCopy];
            let _: () = msg_send![rest, minusSet: caches];
            msg_send![rest, autorelease]
        };
        let since: id = msg_send![class!(NSDate), distantPast];
        let block_ptr = RcBlock::as_ptr(&block) as *const c_void;
        let _: () = msg_send![
            shared_data_store(non_persistent),
            removeDataOfTypes: types
            modifiedSince: since
            completionHandler: block_ptr
        ];
        pool.drain();
    }
}

/// HERDR: A non-persistent store keeps service workers whatever `removeDataOfTypes:` is
/// asked, so the open pages unregister theirs. `done` runs once every page answered
/// (a page stuck in a script never does). Main thread only.
pub fn unregister_service_workers(done: impl FnOnce() + 'static) {
    const UNREGISTER: &str = "const workers = navigator.serviceWorker;\
        if (workers) for (const r of await workers.getRegistrations()) await r.unregister();";
    // callAsyncJavaScript and content worlds came in macOS 11.
    let Some(world_class) = Class::get("WKContentWorld") else { return done() };
    let views: Vec<usize> = webview_map().lock().values().copied().collect();
    let left = std::cell::Cell::new(views.len() + 1);
    let done = std::cell::RefCell::new(Some(done));
    let answered = std::rc::Rc::new(move || {
        left.set(left.get() - 1);
        if left.get() == 0 && let Some(done) = done.borrow_mut().take() {
            done();
        }
    });
    unsafe {
        let pool = NSAutoreleasePool::new(nil);
        let body = nsstring(UNREGISTER);
        let arguments: id = msg_send![class!(NSDictionary), dictionary];
        let world: id = msg_send![world_class, defaultClientWorld];
        for view in views {
            let once = std::cell::Cell::new(Some(answered.clone()));
            let block = RcBlock::new(move |_: *mut AnyObject, _: *mut AnyObject| {
                if let Some(answered) = once.take() {
                    answered();
                }
            });
            let _: () = msg_send![
                view as id,
                callAsyncJavaScript: body
                arguments: arguments
                inFrame: nil
                inContentWorld: world
                completionHandler: RcBlock::as_ptr(&block) as *const c_void
            ];
        }
        let _: () = msg_send![body, release];
        pool.drain();
    }
    answered();
}

unsafe fn configure_webview_config(config: id, non_persistent: bool) {
    unsafe {
        let process_pool = shared_process_pool();
        let _: () = msg_send![config, setProcessPool: process_pool];
        let store = shared_data_store(non_persistent);
        let _: () = msg_send![config, setWebsiteDataStore: store];

        // Match Safari's UA suffix so modern web apps (Google, Clerk, Auth0, etc.)
        // don't reject a bare WKWebView user-agent.
        let ua_suffix = nsstring(SAFARI_APPLICATION_UA);
        let _: () = msg_send![config, setApplicationNameForUserAgent: ua_suffix];
        let _: () = msg_send![ua_suffix, release];

        let has_media_prop: BOOL =
            msg_send![config, respondsToSelector: sel!(setMediaTypesRequiringUserActionForPlayback:)];
        if has_media_prop == YES {
            let _: () = msg_send![config, setMediaTypesRequiringUserActionForPlayback: 0 as NSUInteger];
        }

        let prefs: id = msg_send![config, preferences];
        let _: () = msg_send![prefs, setJavaScriptCanOpenWindowsAutomatically: YES];
        let has_fs: BOOL =
            msg_send![prefs, respondsToSelector: sel!(setElementFullscreenEnabled:)];
        if has_fs == YES {
            let _: () = msg_send![prefs, setElementFullscreenEnabled: YES];
        }
        let key = nsstring("developerExtrasEnabled");
        let val: id = msg_send![class!(NSNumber), numberWithBool: YES];
        let _: () = msg_send![prefs, setValue: val forKey: key];
        let _: () = msg_send![key, release];
    }
}

/// Prewarm WebKit's Networking/WebContent/GPU XPC helper processes in the
/// background so the first localhost navigation doesn't pay a 4+ second cold boot.
pub fn prewarm(non_persistent: bool) {
    ensure_classes();
    PREWARM_VIEW.with(|slot| {
        if slot.get() != 0 {
            return;
        }
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let config: id = msg_send![class!(WKWebViewConfiguration), alloc];
            let config: id = msg_send![config, init];
            configure_webview_config(config, non_persistent);
            let frame = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1.0, 1.0));
            let wv: id = msg_send![class!(WKWebView), alloc];
            let wv: id = msg_send![wv, initWithFrame: frame configuration: config];
            let html = nsstring("<!doctype html>");
            let _: id = msg_send![wv, loadHTMLString: html baseURL: nil];
            let _: () = msg_send![html, release];
            let _: () = msg_send![config, release];
            slot.set(wv as usize);
            pool.drain();
        }
    });
}

/// Handle to a native macOS `WKWebView` wrapped in a clipping `NSView` ordered
/// directly underneath `GPUIView` inside the window's `contentView`.
pub struct NativeWebView {
    tab_id: u64,
    host_view: id,
    clip_view: id,
    webview: id,
    delegate: id,
}

impl NativeWebView {
    /// Must be called on the macOS AppKit main thread.
    pub fn new(tab_id: u64, host_view_ptr: usize, init_script: &str, non_persistent: bool) -> Result<Self, String> {
        ensure_classes();
        if host_view_ptr == 0 {
            return Err("missing host NSView".into());
        }
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let host_view = host_view_ptr as id;
            let content_view: id = msg_send![host_view, superview];
            if content_view.is_null() {
                pool.drain();
                return Err("host NSView has no superview".into());
            }

            let config: id = msg_send![class!(WKWebViewConfiguration), alloc];
            let config: id = msg_send![config, init];
            configure_webview_config(config, non_persistent);
            let ucc: id = msg_send![config, userContentController];

            let delegate: id = msg_send![WK_DELEGATE_CLASS, alloc];
            let delegate: id = msg_send![delegate, init];
            (*delegate).set_ivar(TAB_ID_IVAR, tab_id);

            let handler_name = nsstring("kavex");
            let _: () = msg_send![ucc, addScriptMessageHandler: delegate name: handler_name];
            let _: () = msg_send![handler_name, release];

            if !init_script.is_empty() {
                let src = nsstring(init_script);
                let script: id = msg_send![class!(WKUserScript), alloc];
                let script: id = msg_send![
                    script,
                    initWithSource: src
                    injectionTime: WK_USER_SCRIPT_INJECTION_TIME_AT_DOCUMENT_START
                    forMainFrameOnly: YES
                ];
                let _: () = msg_send![ucc, addUserScript: script];
                let _: () = msg_send![script, release];
                let _: () = msg_send![src, release];
            }

            let initial = NSRect::new(NSPoint::new(0.0, 0.0), NSSize::new(1000.0, 700.0));
            let clip_view: id = msg_send![class!(NSView), alloc];
            let clip_view: id = NSView::initWithFrame_(clip_view, initial);
            clip_view.setWantsLayer(YES);
            let clip_layer: id = msg_send![clip_view, layer];
            if !clip_layer.is_null() {
                let _: () = msg_send![clip_layer, setMasksToBounds: YES];
            }
            let _: () = msg_send![clip_view, setHidden: YES];

            let webview: id = msg_send![WK_WEBVIEW_SUBCLASS, alloc];
            let webview: id = msg_send![webview, initWithFrame: initial configuration: config];
            (*webview).set_ivar(HOST_VIEW_IVAR, host_view_ptr);
            (*webview).set_ivar(ALLOWS_FOCUS_IVAR, NO);
            (*webview).set_ivar(ALLOWS_GESTURES_IVAR, YES);
            (*webview).set_ivar(KEYS_TO_HOST_IVAR, NO);
            (*webview).set_ivar(MOD_SHORTCUTS_IVAR, NO);
            let can_magnify: BOOL =
                msg_send![webview, respondsToSelector: sel!(setAllowsMagnification:)];
            if can_magnify == YES {
                let _: () = msg_send![webview, setAllowsMagnification: YES];
            }
            let can_bf_gestures: BOOL = msg_send![
                webview,
                respondsToSelector: sel!(setAllowsBackForwardNavigationGestures:)
            ];
            if can_bf_gestures == YES {
                let _: () = msg_send![webview, setAllowsBackForwardNavigationGestures: YES];
            }
            let _: () = msg_send![webview, setNavigationDelegate: delegate];
            let _: () = msg_send![webview, setUIDelegate: delegate];
            for key_name in ["title", "loading"] {
                let obs_key = nsstring(key_name);
                let _: () = msg_send![
                    webview,
                    addObserver: delegate
                    forKeyPath: obs_key
                    options: NS_KEY_VALUE_OBSERVING_OPTION_NEW
                    context: ptr::null_mut::<c_void>()
                ];
                let _: () = msg_send![obs_key, release];
            }
            let can_inspect: BOOL = msg_send![webview, respondsToSelector: sel!(setInspectable:)];
            if can_inspect == YES {
                let _: () = msg_send![webview, setInspectable: YES];
            }

            clip_view.addSubview_(webview);
            // Order directly BELOW GPUIView so GPUI's transparent CAMetalLayer
            // composites overlays (Design Mode pins, annotation box, popups, modals) on top.
            let _: () = msg_send![
                content_view,
                addSubview: clip_view
                positioned: NSWindowOrderingMode::NSWindowBelow
                relativeTo: host_view
            ];

            let _: () = msg_send![config, release];
            pool.drain();

            webview_map().lock().insert(tab_id, webview as usize);

            Ok(Self {
                tab_id,
                host_view,
                clip_view,
                webview,
                delegate,
            })
        }
    }

    pub fn set_layout(
        &self,
        fit: (f64, f64, f64, f64),
        clip: (f64, f64, f64, f64),
        visible: bool,
    ) {
        unsafe {
            let content_view: id = msg_send![self.host_view, superview];
            if content_view.is_null() {
                return;
            }
            let content_bounds = NSView::bounds(content_view);
            let total_h = content_bounds.size.height;

            let (cx, cy, cw, ch) = clip;
            let (fx, fy, fw, fh) = fit;
            let cw = cw.max(1.0);
            let ch = ch.max(1.0);
            let fw = fw.max(1.0);
            let fh = fh.max(1.0);

            // Convert top-left GPUI points into AppKit bottom-left NSView coordinates.
            let clip_rect = NSRect::new(
                NSPoint::new(cx, total_h - (cy + ch)),
                NSSize::new(cw, ch),
            );
            let wv_rect = NSRect::new(
                NSPoint::new(fx - cx, (cy + ch) - (fy + fh)),
                NSSize::new(fw, fh),
            );
            if !visible {
                self.unfocus();
            }
            let _: () = msg_send![self.clip_view, setFrame: clip_rect];
            let _: () = msg_send![self.webview, setFrame: wv_rect];
            let _: () = msg_send![self.clip_view, setHidden: if visible { NO } else { YES }];
        }
    }

    pub fn set_visible(&self, visible: bool) {
        unsafe {
            if !visible {
                self.unfocus();
            }
            let _: () = msg_send![self.clip_view, setHidden: if visible { NO } else { YES }];
        }
    }

    pub fn navigate(&self, url: &str) {
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let s = nsstring(url);
            let nsurl: id = msg_send![class!(NSURL), URLWithString: s];
            if !nsurl.is_null() {
                let req: id = msg_send![class!(NSURLRequest), requestWithURL: nsurl];
                let _: id = msg_send![self.webview, loadRequest: req];
            }
            let _: () = msg_send![s, release];
            pool.drain();
        }
    }

    pub fn load_html(&self, html: &str) {
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let s = nsstring(html);
            let _: id = msg_send![self.webview, loadHTMLString: s baseURL: nil];
            let _: () = msg_send![s, release];
            pool.drain();
        }
    }

    pub fn go_back(&self) {
        unsafe {
            let _: id = msg_send![self.webview, goBack];
        }
    }

    pub fn go_forward(&self) {
        unsafe {
            let _: id = msg_send![self.webview, goForward];
        }
    }

    pub fn reload(&self) {
        unsafe {
            let _: id = msg_send![self.webview, reload];
        }
    }

    pub fn reload_from_origin(&self) {
        unsafe {
            let _: id = msg_send![self.webview, reloadFromOrigin];
        }
    }

    pub fn stop(&self) {
        unsafe {
            let _: () = msg_send![self.webview, stopLoading];
        }
    }

    pub fn url(&self) -> String {
        unsafe { webview_url_string(self.webview) }
    }

    pub fn title(&self) -> String {
        unsafe { webview_title_string(self.webview) }
    }

    pub fn can_go_back(&self) -> bool {
        unsafe {
            let b: BOOL = msg_send![self.webview, canGoBack];
            b == YES
        }
    }

    pub fn can_go_forward(&self) -> bool {
        unsafe {
            let b: BOOL = msg_send![self.webview, canGoForward];
            b == YES
        }
    }

    pub fn is_loading(&self) -> bool {
        unsafe {
            let b: BOOL = msg_send![self.webview, isLoading];
            b == YES
        }
    }

    pub fn set_custom_user_agent(&self, ua: Option<&str>) {
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            match ua {
                Some(ua) if !ua.is_empty() => {
                    let s = nsstring(ua);
                    let _: () = msg_send![self.webview, setCustomUserAgent: s];
                    let _: () = msg_send![s, release];
                }
                _ => {
                    let _: () = msg_send![self.webview, setCustomUserAgent: nil];
                }
            }
            pool.drain();
        }
    }

    /// WebKit answers `prefers-color-scheme` from the view's effective
    /// appearance; `None` inherits the window's, which follows the system.
    pub fn set_dark_appearance(&self, dark: Option<bool>) {
        unsafe {
            let appearance: id = match dark {
                Some(dark) => {
                    let name = if dark {
                        crate::window_appearance::NSAppearanceNameDarkAqua
                    } else {
                        crate::window_appearance::NSAppearanceNameAqua
                    };
                    msg_send![class!(NSAppearance), appearanceNamed: name]
                }
                None => nil,
            };
            let _: () = msg_send![self.webview, setAppearance: appearance];
        }
    }

    pub fn set_page_zoom(&self, zoom: f64) {
        unsafe {
            let responds: BOOL = msg_send![self.webview, respondsToSelector: sel!(setPageZoom:)];
            if responds == YES {
                let _: () = msg_send![self.webview, setPageZoom: zoom.clamp(0.05, 10.0)];
            }
        }
    }

    pub fn history(&self) -> (Vec<(String, String)>, usize) {
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let list: id = msg_send![self.webview, backForwardList];
            if list.is_null() {
                pool.drain();
                return (Vec::new(), 0);
            }
            let back: id = msg_send![list, backList];
            let current: id = msg_send![list, currentItem];
            let forward: id = msg_send![list, forwardList];
            let mut items = Vec::new();
            let push_item = |items: &mut Vec<(String, String)>, item: id| {
                if item.is_null() {
                    return;
                }
                let url_obj: id = msg_send![item, URL];
                let abs: id = if !url_obj.is_null() {
                    msg_send![url_obj, absoluteString]
                } else {
                    nil
                };
                let title_obj: id = msg_send![item, title];
                items.push((from_nsstring(abs), from_nsstring(title_obj)));
            };
            if !back.is_null() {
                let n: NSUInteger = msg_send![back, count];
                for i in 0..n {
                    let item: id = msg_send![back, objectAtIndex: i];
                    push_item(&mut items, item);
                }
            }
            let index = items.len();
            push_item(&mut items, current);
            if !forward.is_null() {
                let n: NSUInteger = msg_send![forward, count];
                for i in 0..n {
                    let item: id = msg_send![forward, objectAtIndex: i];
                    push_item(&mut items, item);
                }
            }
            pool.drain();
            (items, index)
        }
    }

    pub fn focus(&self) -> bool {
        unsafe {
            let hidden: BOOL = msg_send![self.webview, isHiddenOrHasHiddenAncestor];
            if hidden == YES {
                return false;
            }
            let win: id = msg_send![self.host_view, window];
            if win.is_null() {
                return false;
            }
            revoke_allows_focus_for_host(self.host_view as usize, Some(self.webview));
            (*(self.webview as *mut Object)).set_ivar(ALLOWS_FOCUS_IVAR, YES);
            if !webview_owns_focus(self.webview) {
                let _: BOOL = msg_send![win, makeFirstResponder: self.webview];
            }
            if webview_owns_focus(self.webview) {
                mark_webview_claimed_mouse_down();
                true
            } else {
                (*(self.webview as *mut Object)).set_ivar(ALLOWS_FOCUS_IVAR, NO);
                false
            }
        }
    }

    pub fn owns_focus(&self) -> bool {
        unsafe { webview_owns_focus(self.webview) }
    }

    pub fn unfocus(&self) {
        unsafe {
            (*(self.webview as *mut Object)).set_ivar(ALLOWS_FOCUS_IVAR, NO);
            if webview_owns_focus(self.webview) {
                let win: id = msg_send![self.host_view, window];
                if !win.is_null() {
                    let _: BOOL = msg_send![win, makeFirstResponder: self.host_view];
                }
            }
        }
    }

    /// While set, the page keeps its focus but every key goes to the app (Design mode).
    pub fn set_keys_to_host(&self, on: bool) {
        unsafe {
            (*(self.webview as *mut Object)).set_ivar(KEYS_TO_HOST_IVAR, if on { YES } else { NO });
        }
    }

    pub fn set_mod_shortcuts(&self, on: bool) {
        unsafe {
            (*(self.webview as *mut Object)).set_ivar(MOD_SHORTCUTS_IVAR, if on { YES } else { NO });
        }
    }

    pub fn set_allows_gestures(&self, allows: bool) {
        unsafe {
            (*(self.webview as *mut Object))
                .set_ivar(ALLOWS_GESTURES_IVAR, if allows { YES } else { NO });
        }
    }

    pub fn forward_current_mouse_or_scroll(&self, kind: &str, button: Option<gpui::MouseButton>) -> bool {
        forward_event_for_tab(self.tab_id, kind, button, false)
    }

    /// HERDR: WebKit can't stop a page script that never returns, and a closed
    /// view leaves its content process spinning. This ends that process (the
    /// plain `_killWebContentProcess` doesn't end a spinning one).
    pub fn kill_content_process(&self) {
        unsafe {
            let sel = sel!(_killWebContentProcessAndResetState);
            let can: BOOL = msg_send![self.webview, respondsToSelector: sel];
            if can == YES {
                let _: () = msg_send![self.webview, _killWebContentProcessAndResetState];
            }
        }
    }

    /// Answers the page's open dialog; false when it shows none.
    pub fn answer_dialog(&self, accept: bool, text: Option<&str>) -> bool {
        // At exit thread-locals drop newest first, so DIALOGS may be gone before the web views.
        let pending = DIALOGS.try_with(|dialogs| dialogs.borrow_mut().remove(&self.tab_id)).ok().flatten();
        pending.map(|pending| pending.answer(accept, text)).is_some()
    }

    pub fn eval_js_string(&self, script: &str, done: impl FnOnce(Result<String, String>) + 'static) {
        let done_cell = std::cell::RefCell::new(Some(done));
        let block = RcBlock::new(move |result: *mut AnyObject, error: *mut AnyObject| {
            let Some(cb) = done_cell.borrow_mut().take() else {
                return;
            };
            unsafe {
                let result = result as id;
                let error = error as id;
                if !error.is_null() {
                    // HERDR: the page's own message ("SyntaxError: ...") beats WebKit's generic one.
                    let info: id = msg_send![error, userInfo];
                    let key = nsstring("WKJavaScriptExceptionMessage");
                    let message: id = if info.is_null() { nil } else { msg_send![info, objectForKey: key] };
                    let _: () = msg_send![key, release];
                    let text = if message.is_null() { String::new() } else { from_nsstring(message) };
                    if text.is_empty() {
                        let desc: id = msg_send![error, localizedDescription];
                        cb(Err(from_nsstring(desc)));
                    } else {
                        cb(Err(text));
                    }
                } else if result.is_null() {
                    cb(Ok(String::new()));
                } else {
                    let is_str: BOOL = msg_send![result, isKindOfClass: class!(NSString)];
                    if is_str == YES {
                        cb(Ok(from_nsstring(result)));
                    } else {
                        let desc: id = msg_send![result, description];
                        cb(Ok(from_nsstring(desc)));
                    }
                }
            }
        });
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let js = nsstring(script);
            let block_ptr = RcBlock::as_ptr(&block) as *const c_void;
            let _: () = msg_send![
                self.webview,
                evaluateJavaScript: js
                completionHandler: block_ptr
            ];
            let _: () = msg_send![js, release];
            pool.drain();
        }
    }

    /// Capture a live GPU-composited snapshot of the WKWebView (or optional
    /// sub-rect in top-left CSS points) as PNG bytes without disturbing the viewport.
    pub fn take_snapshot_png(
        &self,
        rect: Option<(f64, f64, f64, f64)>,
        snapshot_width: Option<f64>,
        done: impl FnOnce(Result<Vec<u8>, String>) + 'static,
    ) {
        let done_cell = std::cell::RefCell::new(Some(done));
        let block = RcBlock::new(move |ns_image: *mut AnyObject, error: *mut AnyObject| {
            let Some(cb) = done_cell.borrow_mut().take() else {
                return;
            };
            unsafe {
                let ns_image = ns_image as id;
                let error = error as id;
                if !error.is_null() {
                    let desc: id = msg_send![error, localizedDescription];
                    cb(Err(from_nsstring(desc)));
                    return;
                }
                if ns_image.is_null() {
                    cb(Err("WKWebView snapshot returned nil image".into()));
                    return;
                }
                let pool = NSAutoreleasePool::new(nil);
                let tiff: id = msg_send![ns_image, TIFFRepresentation];
                if tiff.is_null() {
                    pool.drain();
                    cb(Err("failed to extract TIFF from snapshot NSImage".into()));
                    return;
                }
                let rep: id = msg_send![class!(NSBitmapImageRep), imageRepWithData: tiff];
                if rep.is_null() {
                    pool.drain();
                    cb(Err("failed to create NSBitmapImageRep".into()));
                    return;
                }
                let empty_props: id = NSDictionary::dictionary(nil);
                let png_data: id = msg_send![
                    rep,
                    representationUsingType: NS_BITMAP_IMAGE_FILE_TYPE_PNG
                    properties: empty_props
                ];
                if png_data.is_null() {
                    pool.drain();
                    cb(Err("failed to encode PNG from NSBitmapImageRep".into()));
                    return;
                }
                let len = NSData::length(png_data) as usize;
                let ptr = NSData::bytes(png_data) as *const u8;
                let bytes = if len > 0 && !ptr.is_null() {
                    std::slice::from_raw_parts(ptr, len).to_vec()
                } else {
                    Vec::new()
                };
                pool.drain();
                if bytes.is_empty() {
                    cb(Err("snapshot PNG was empty".into()));
                } else {
                    cb(Ok(bytes));
                }
            }
        });
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let cfg: id = msg_send![class!(WKSnapshotConfiguration), alloc];
            let cfg: id = msg_send![cfg, init];
            if let Some((x, y, w, h)) = rect {
                let r = NSRect::new(NSPoint::new(x, y), NSSize::new(w, h));
                let _: () = msg_send![cfg, setRect: r];
            }
            if let Some(sw) = snapshot_width {
                let num: id = msg_send![class!(NSNumber), numberWithDouble: sw];
                let _: () = msg_send![cfg, setSnapshotWidth: num];
            }
            let responds: BOOL =
                msg_send![cfg, respondsToSelector: sel!(setAfterScreenUpdates:)];
            if responds == YES {
                let _: () = msg_send![cfg, setAfterScreenUpdates: YES];
            }
            let block_ptr = RcBlock::as_ptr(&block) as *const c_void;
            let _: () = msg_send![
                self.webview,
                takeSnapshotWithConfiguration: cfg
                completionHandler: block_ptr
            ];
            let _: () = msg_send![cfg, release];
            pool.drain();
        }
    }
}

impl Drop for NativeWebView {
    fn drop(&mut self) {
        // WebKit raises if a dialog's completion handler is released uncalled.
        self.answer_dialog(false, None);
        self.unfocus();
        webview_map().lock().remove(&self.tab_id);
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let wv_cfg: id = msg_send![self.webview, configuration];
            if !wv_cfg.is_null() {
                let ucc: id = msg_send![wv_cfg, userContentController];
                if !ucc.is_null() {
                    let handler_name = nsstring("kavex");
                    let _: () = msg_send![ucc, removeScriptMessageHandlerForName: handler_name];
                    let _: () = msg_send![handler_name, release];
                }
            }
            for key_name in ["title", "loading"] {
                let obs_key = nsstring(key_name);
                let _: () = msg_send![self.webview, removeObserver: self.delegate forKeyPath: obs_key];
                let _: () = msg_send![obs_key, release];
            }
            let _: () = msg_send![self.webview, setNavigationDelegate: nil];
            let _: () = msg_send![self.webview, setUIDelegate: nil];
            let _: () = msg_send![self.webview, stopLoading];
            let _: () = msg_send![self.webview, removeFromSuperview];
            let _: () = msg_send![self.clip_view, removeFromSuperview];
            let _: () = msg_send![self.webview, release];
            let _: () = msg_send![self.clip_view, release];
            let _: () = msg_send![self.delegate, release];
            pool.drain();
        }
    }
}

pub fn host_is_first_responder(host_view_ptr: usize) -> bool {
    if host_view_ptr == 0 {
        return false;
    }
    unsafe {
        let host_view = host_view_ptr as id;
        let win: id = msg_send![host_view, window];
        if win.is_null() {
            return false;
        }
        let fr: id = msg_send![win, firstResponder];
        fr == host_view
    }
}

pub fn return_focus_to_host(host_view_ptr: usize) {
    if host_view_ptr == 0 {
        return;
    }
    unsafe {
        revoke_allows_focus_for_host(host_view_ptr, None);
        let host_view = host_view_ptr as id;
        let win: id = msg_send![host_view, window];
        if !win.is_null() {
            let fr: id = msg_send![win, firstResponder];
            if fr != host_view {
                let _: BOOL = msg_send![win, makeFirstResponder: host_view];
            }
        }
    }
}

pub(crate) unsafe fn forward_host_gesture_event(host_view_ptr: usize, event: id) -> bool {
    use cocoa::appkit::NSEventType;
    if host_view_ptr == 0 || event.is_null() {
        return false;
    }
    let wvs: Vec<usize> = webview_map().lock().values().copied().collect();
    if wvs.is_empty() {
        return false;
    }
    unsafe {
        let host_view = host_view_ptr as id;
        let content_view: id = msg_send![host_view, superview];
        if content_view.is_null() {
            return false;
        }
        let pt_in_win: NSPoint = msg_send![event, locationInWindow];
        let pt_in_content: NSPoint =
            msg_send![content_view, convertPoint: pt_in_win fromView: nil];
        let mut target_wv: id = nil;
        for ptr in wvs {
            let wv = ptr as id;
            if wv.is_null() {
                continue;
            }
            let obj = &*(wv as *const Object);
            let hv: usize = *obj.get_ivar(HOST_VIEW_IVAR);
            if hv != host_view_ptr {
                continue;
            }
            let allows_gestures: BOOL = *obj.get_ivar(ALLOWS_GESTURES_IVAR);
            if allows_gestures != YES {
                continue;
            }
            let hidden: BOOL = msg_send![wv, isHiddenOrHasHiddenAncestor];
            if hidden == YES {
                continue;
            }
            let clip_view: id = msg_send![wv, superview];
            if clip_view.is_null() {
                continue;
            }
            let frame: NSRect = NSView::frame(clip_view);
            if pt_in_content.x >= frame.origin.x
                && pt_in_content.x <= frame.origin.x + frame.size.width
                && pt_in_content.y >= frame.origin.y
                && pt_in_content.y <= frame.origin.y + frame.size.height
            {
                target_wv = wv;
                break;
            }
        }
        if target_wv.is_null() {
            return false;
        }
        let ty: NSEventType = msg_send![event, type];
        let ty_raw = ty as u64;
        if ty_raw == NS_EVENT_TYPE_SMART_MAGNIFY {
            let _: () = msg_send![target_wv, smartMagnifyWithEvent: event];
            return true;
        }
        match ty {
            NSEventType::NSEventTypeRotate => {
                let _: () = msg_send![target_wv, rotateWithEvent: event];
                true
            }
            NSEventType::NSEventTypeBeginGesture => {
                let _: () = msg_send![target_wv, beginGestureWithEvent: event];
                true
            }
            NSEventType::NSEventTypeEndGesture => {
                let _: () = msg_send![target_wv, endGestureWithEvent: event];
                true
            }
            NSEventType::NSEventTypeMagnify => {
                let _: () = msg_send![target_wv, magnifyWithEvent: event];
                true
            }
            _ => false,
        }
    }
}

/// The page gets a click held with Cmd as a plain click: Cmd there means "use the page", not
/// "open in a new tab".
unsafe fn without_command(event: id) -> id {
    use cocoa::appkit::NSEventType;
    unsafe {
        let flags: NSEventModifierFlags = msg_send![event, modifierFlags];
        if !flags.contains(NSEventModifierFlags::NSCommandKeyMask) {
            return event;
        }
        let ty: NSEventType = msg_send![event, type];
        if !matches!(
            ty,
            NSEventType::NSMouseMoved
                | NSEventType::NSLeftMouseDown
                | NSEventType::NSLeftMouseUp
                | NSEventType::NSLeftMouseDragged
                | NSEventType::NSRightMouseDown
                | NSEventType::NSRightMouseUp
                | NSEventType::NSRightMouseDragged
                | NSEventType::NSOtherMouseDown
                | NSEventType::NSOtherMouseUp
                | NSEventType::NSOtherMouseDragged
        ) {
            return event;
        }
        let location: NSPoint = msg_send![event, locationInWindow];
        let timestamp: f64 = msg_send![event, timestamp];
        let window_number: NSInteger = msg_send![event, windowNumber];
        let number: NSInteger = msg_send![event, eventNumber];
        let clicks: NSInteger = if matches!(ty, NSEventType::NSMouseMoved) {
            0
        } else {
            msg_send![event, clickCount]
        };
        let pressure: f32 = msg_send![event, pressure];
        let copy: id = msg_send![class!(NSEvent),
            mouseEventWithType: ty
            location: location
            modifierFlags: flags & !NSEventModifierFlags::NSCommandKeyMask
            timestamp: timestamp
            windowNumber: window_number
            context: nil
            eventNumber: number
            clickCount: clicks
            pressure: pressure];
        if copy.is_null() { event } else { copy }
    }
}

pub(crate) fn routing_hover_through(host: &Object) -> bool {
    HOVER_HOST.with(|slot| slot.get() == host as *const Object as usize)
}

// Recent WebKit installs a separate NSTrackingArea owner for mouse movement.
// Sending mouseMoved: to WKWebView itself misses it. The owner also checks that
// the web view is topmost. Let that synchronous check see through GPUIView only
// after GPUI has hit-tested the page (including popups, pins and Design mode).
unsafe fn forward_tracking_event(wv: id, event: id, leaving: bool) -> bool {
    use objc2_app_kit::NSTrackingAreaOptions;
    unsafe {
        let areas: id = msg_send![wv, trackingAreas];
        let count: NSUInteger = msg_send![areas, count];
        for i in 0..count {
            let area: id = msg_send![areas, objectAtIndex: i];
            let options: NSUInteger = msg_send![area, options];
            if options & NSTrackingAreaOptions::MouseMoved.0 as NSUInteger == 0 {
                continue;
            }
            let owner: id = msg_send![area, owner];
            let action = if leaving { sel!(mouseExited:) } else { sel!(mouseMoved:) };
            let responds: BOOL = msg_send![owner, respondsToSelector: action];
            if responds != YES {
                continue;
            }
            let host = *(*wv).get_ivar::<usize>(HOST_VIEW_IVAR);
            HOVER_HOST.with(|slot| {
                let previous = slot.replace(host);
                if leaving {
                    let _: () = msg_send![owner, mouseExited: event];
                } else {
                    let _: () = msg_send![owner, mouseMoved: event];
                }
                slot.set(previous);
            });
            return true;
        }
        false
    }
}

pub fn forward_event_for_tab(
    tab_id: u64,
    kind: &str,
    button: Option<gpui::MouseButton>,
    strip_command: bool,
) -> bool {
    let Some(wv_ptr) = webview_map().lock().get(&tab_id).copied() else {
        return false;
    };
    unsafe {
        let wv = wv_ptr as id;
        let hidden: BOOL = msg_send![wv, isHiddenOrHasHiddenAncestor];
        if hidden == YES {
            return false;
        }
        if kind == "leave" {
            // Crossing into GPUI chrome or a popup need not leave the NSWindow.
            let win: id = msg_send![wv, window];
            if win.is_null() {
                return false;
            }
            let number: NSInteger = msg_send![win, windowNumber];
            let event: id = msg_send![class!(NSEvent),
                enterExitEventWithType: cocoa::appkit::NSEventType::NSMouseExited
                location: NSPoint::new(-1., -1.) modifierFlags: 0usize
                timestamp: 0.0f64 windowNumber: number context: nil eventNumber: 0isize
                trackingNumber: 0isize userData: ptr::null_mut::<c_void>()];
            return !event.is_null() && forward_tracking_event(wv, event, true);
        }
        let clip_view: id = msg_send![wv, superview];
        if clip_view.is_null() {
            return false;
        }
        let content_view: id = msg_send![clip_view, superview];
        if content_view.is_null() {
            return false;
        }
        let event = current_forward_event(kind);
        if event.is_null() {
            return false;
        }
        let event = if strip_command { without_command(event) } else { event };
        if kind == "move" && button.is_none() && forward_tracking_event(wv, event, false) {
            return true;
        }
        let pt_in_win: NSPoint = msg_send![event, locationInWindow];
        let pt_in_content: NSPoint =
            msg_send![content_view, convertPoint: pt_in_win fromView: nil];
        let pt_in_clip: NSPoint =
            msg_send![clip_view, convertPoint: pt_in_content fromView: content_view];
        let hit: id = msg_send![wv, hitTest: pt_in_clip];
        let target = if hit.is_null() { wv } else { hit };
        match (kind, button) {
            ("wheel", _) => {
                let _: () = msg_send![target, scrollWheel: event];
                true
            }
            ("magnify", _) => {
                let _: () = msg_send![wv, magnifyWithEvent: event];
                true
            }
            ("smart_magnify", _) => {
                let _: () = msg_send![wv, smartMagnifyWithEvent: event];
                true
            }
            ("rotate", _) => {
                let _: () = msg_send![wv, rotateWithEvent: event];
                true
            }
            ("swipe", _) => {
                let _: () = msg_send![wv, swipeWithEvent: event];
                true
            }
            ("begin_gesture", _) => {
                let _: () = msg_send![wv, beginGestureWithEvent: event];
                true
            }
            ("end_gesture", _) => {
                let _: () = msg_send![wv, endGestureWithEvent: event];
                true
            }
            ("move", Some(gpui::MouseButton::Left)) => {
                let _: () = msg_send![target, mouseDragged: event];
                true
            }
            ("move", Some(gpui::MouseButton::Right)) => {
                let _: () = msg_send![target, rightMouseDragged: event];
                true
            }
            ("move", Some(gpui::MouseButton::Middle)) => {
                let _: () = msg_send![target, otherMouseDragged: event];
                true
            }
            ("move", _) => {
                let _: () = msg_send![target, mouseMoved: event];
                true
            }
            ("down", Some(gpui::MouseButton::Left)) => {
                let _: () = msg_send![target, mouseDown: event];
                true
            }
            ("up", Some(gpui::MouseButton::Left)) => {
                let _: () = msg_send![target, mouseUp: event];
                true
            }
            ("down", Some(gpui::MouseButton::Right)) => {
                let _: () = msg_send![target, rightMouseDown: event];
                true
            }
            ("up", Some(gpui::MouseButton::Right)) => {
                let _: () = msg_send![target, rightMouseUp: event];
                true
            }
            ("down", Some(gpui::MouseButton::Middle)) => {
                let _: () = msg_send![target, otherMouseDown: event];
                true
            }
            ("up", Some(gpui::MouseButton::Middle)) => {
                let _: () = msg_send![target, otherMouseUp: event];
                true
            }
            _ => false,
        }
    }
}
