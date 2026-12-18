//! Minimal dynamic C ABI bindings for Chromium Embedded Framework (CEF 156)
//! on Linux, loaded at runtime via `dlopen` so Kavex has zero compile-time or
//! link-time dependency on `libcef.so` and gracefully falls back to
//! `browser-helper` when CEF is not staged.

#![allow(dead_code)]

use std::ffi::{CStr, CString, c_char, c_int, c_void};
use std::path::Path;
use std::ptr;
use std::sync::atomic::{AtomicIsize, Ordering};

pub const CEF_API_VERSION_15600: c_int = 15600;
pub const CEF_RUNTIME_STYLE_ALLOY: c_int = 2;
pub const TID_UI: c_int = 0;
pub const LOGSEVERITY_DISABLE: c_int = 99;
pub const LOGSEVERITY_ERROR: c_int = 4;
pub const LOGSEVERITY_WARNING: c_int = 3;
pub const PET_VIEW: c_int = 0;
pub const PET_POPUP: c_int = 1;

pub const MBT_LEFT: c_int = 0;
pub const MBT_MIDDLE: c_int = 1;
pub const MBT_RIGHT: c_int = 2;

pub const KEYEVENT_RAWKEYDOWN: c_int = 0;
pub const KEYEVENT_KEYDOWN: c_int = 1;
pub const KEYEVENT_KEYUP: c_int = 2;
pub const KEYEVENT_CHAR: c_int = 3;

pub const EVENTFLAG_SHIFT_DOWN: u32 = 1 << 1;
pub const EVENTFLAG_CONTROL_DOWN: u32 = 1 << 2;
pub const EVENTFLAG_ALT_DOWN: u32 = 1 << 3;
pub const EVENTFLAG_LEFT_MOUSE_BUTTON: u32 = 1 << 4;
pub const EVENTFLAG_MIDDLE_MOUSE_BUTTON: u32 = 1 << 5;
pub const EVENTFLAG_RIGHT_MOUSE_BUTTON: u32 = 1 << 6;
pub const EVENTFLAG_COMMAND_DOWN: u32 = 1 << 7;
pub const EVENTFLAG_IS_REPEAT: u32 = 1 << 13;

// POSIX / Linux FFI (declared directly so Cargo.toml / Cargo.lock stay unchanged).
pub const RTLD_NOW: c_int = 0x0002;
pub const RTLD_LOCAL: c_int = 0x0000;
pub const AF_UNIX: c_int = 1;
pub const SOCK_STREAM: c_int = 1;
pub const SOL_SOCKET: c_int = 1;
pub const SCM_RIGHTS: c_int = 1;
pub const F_SETFD: c_int = 2;
pub const FD_CLOEXEC: c_int = 1;
pub const PROT_READ: c_int = 1;
pub const PROT_WRITE: c_int = 2;
pub const MAP_SHARED: c_int = 1;
pub const MFD_CLOEXEC: u32 = 1;
pub const POLLIN: i16 = 0x0001;
pub const MAP_FAILED: *mut c_void = usize::MAX as *mut c_void;

#[repr(C)]
pub struct Iovec {
    pub iov_base: *mut c_void,
    pub iov_len: usize,
}

#[repr(C)]
pub struct Msghdr {
    pub msg_name: *mut c_void,
    pub msg_namelen: u32,
    pub _pad0: u32,
    pub msg_iov: *mut Iovec,
    pub msg_iovlen: usize,
    pub msg_control: *mut c_void,
    pub msg_controllen: usize,
    pub msg_flags: c_int,
    pub _pad1: c_int,
}

#[repr(C)]
pub struct Cmsghdr {
    pub cmsg_len: usize,
    pub cmsg_level: c_int,
    pub cmsg_type: c_int,
}

#[repr(C)]
pub struct PollFd {
    pub fd: c_int,
    pub events: i16,
    pub revents: i16,
}

unsafe extern "C" {
    pub fn dlopen(filename: *const c_char, flags: c_int) -> *mut c_void;
    pub fn dlsym(handle: *mut c_void, symbol: *const c_char) -> *mut c_void;
    pub fn dlerror() -> *const c_char;
    pub fn socketpair(domain: c_int, ty: c_int, protocol: c_int, sv: *mut c_int) -> c_int;
    pub fn fcntl(fd: c_int, cmd: c_int, ...) -> c_int;
    pub fn close(fd: c_int) -> c_int;
    pub fn read(fd: c_int, buf: *mut c_void, count: usize) -> isize;
    pub fn write(fd: c_int, buf: *const c_void, count: usize) -> isize;
    pub fn sendmsg(sockfd: c_int, msg: *const Msghdr, flags: c_int) -> isize;
    pub fn recvmsg(sockfd: c_int, msg: *mut Msghdr, flags: c_int) -> isize;
    pub fn poll(fds: *mut PollFd, nfds: u64, timeout: c_int) -> c_int;
    pub fn memfd_create(name: *const c_char, flags: u32) -> c_int;
    pub fn ftruncate(fd: c_int, length: i64) -> c_int;
    pub fn mmap(
        addr: *mut c_void,
        length: usize,
        prot: c_int,
        flags: c_int,
        fd: c_int,
        offset: i64,
    ) -> *mut c_void;
    pub fn munmap(addr: *mut c_void, length: usize) -> c_int;
}

// ---------- CEF Primitive Structs ----------

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CefBaseRefCounted {
    pub size: usize,
    pub add_ref: Option<unsafe extern "C" fn(*mut CefBaseRefCounted)>,
    pub release: Option<unsafe extern "C" fn(*mut CefBaseRefCounted) -> c_int>,
    pub has_one_ref: Option<unsafe extern "C" fn(*mut CefBaseRefCounted) -> c_int>,
    pub has_at_least_one_ref: Option<unsafe extern "C" fn(*mut CefBaseRefCounted) -> c_int>,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CefString {
    pub str: *mut u16,
    pub length: usize,
    pub dtor: Option<unsafe extern "C" fn(*mut u16)>,
}

impl Default for CefString {
    fn default() -> Self {
        Self {
            str: ptr::null_mut(),
            length: 0,
            dtor: None,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CefStringUtf8 {
    pub str: *mut c_char,
    pub length: usize,
    pub dtor: Option<unsafe extern "C" fn(*mut c_char)>,
}

impl Default for CefStringUtf8 {
    fn default() -> Self {
        Self {
            str: ptr::null_mut(),
            length: 0,
            dtor: None,
        }
    }
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct CefRect {
    pub x: c_int,
    pub y: c_int,
    pub width: c_int,
    pub height: c_int,
}

#[repr(C)]
#[derive(Clone, Copy, Default, Debug)]
pub struct CefPoint {
    pub x: c_int,
    pub y: c_int,
}

#[repr(C)]
pub struct CefMainArgs {
    pub argc: c_int,
    pub _pad: c_int,
    pub argv: *mut *mut c_char,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CefScreenInfo {
    pub size: usize,
    pub device_scale_factor: f32,
    pub depth: c_int,
    pub depth_per_component: c_int,
    pub is_monochrome: c_int,
    pub rect: CefRect,
    pub available_rect: CefRect,
}

#[repr(C)]
#[derive(Clone, Copy, Default)]
pub struct CefMouseEvent {
    pub x: c_int,
    pub y: c_int,
    pub modifiers: u32,
}

#[repr(C)]
#[derive(Clone, Copy)]
pub struct CefKeyEvent {
    pub size: usize,
    pub kind: c_int,
    pub modifiers: u32,
    pub windows_key_code: c_int,
    pub native_key_code: c_int,
    pub is_system_key: c_int,
    pub character: u16,
    pub unmodified_character: u16,
    pub focus_on_editable_field: c_int,
    pub _pad: c_int,
}

impl Default for CefKeyEvent {
    fn default() -> Self {
        Self {
            size: std::mem::size_of::<Self>(),
            kind: KEYEVENT_RAWKEYDOWN,
            modifiers: 0,
            windows_key_code: 0,
            native_key_code: 0,
            is_system_key: 0,
            character: 0,
            unmodified_character: 0,
            focus_on_editable_field: 0,
            _pad: 0,
        }
    }
}

// ---------- Byte-Backed Exact-Offset CEF 156 Structs ----------

#[inline]
unsafe fn write_at<T>(base: *mut u8, offset: usize, value: T) {
    unsafe { ptr::write(base.add(offset) as *mut T, value) }
}

#[inline]
unsafe fn read_at<T: Copy>(base: *const u8, offset: usize) -> T {
    unsafe { ptr::read(base.add(offset) as *const T) }
}

#[repr(C, align(8))]
pub struct CefSettings {
    pub raw: [u8; 496],
}

impl CefSettings {
    pub fn new() -> Self {
        let mut s = Self { raw: [0; 496] };
        unsafe { write_at(s.raw.as_mut_ptr(), 0, std::mem::size_of::<Self>()) };
        s
    }
    pub fn set_no_sandbox(&mut self, v: bool) {
        unsafe { write_at(self.raw.as_mut_ptr(), 8, v as c_int) };
    }
    pub fn set_browser_subprocess_path(&mut self, s: CefString) {
        unsafe { write_at(self.raw.as_mut_ptr(), 16, s) };
    }
    pub fn set_multi_threaded_message_loop(&mut self, v: bool) {
        unsafe { write_at(self.raw.as_mut_ptr(), 88, v as c_int) };
    }
    pub fn set_external_message_pump(&mut self, v: bool) {
        unsafe { write_at(self.raw.as_mut_ptr(), 92, v as c_int) };
    }
    pub fn set_windowless_rendering_enabled(&mut self, v: bool) {
        unsafe { write_at(self.raw.as_mut_ptr(), 96, v as c_int) };
    }
    pub fn set_cache_path(&mut self, s: CefString) {
        unsafe { write_at(self.raw.as_mut_ptr(), 104, s) };
    }
    pub fn set_root_cache_path(&mut self, s: CefString) {
        unsafe { write_at(self.raw.as_mut_ptr(), 128, s) };
    }
    pub fn set_log_severity(&mut self, v: c_int) {
        unsafe { write_at(self.raw.as_mut_ptr(), 256, v) };
    }
    pub fn set_resources_dir_path(&mut self, s: CefString) {
        unsafe { write_at(self.raw.as_mut_ptr(), 288, s) };
    }
    pub fn set_locales_dir_path(&mut self, s: CefString) {
        unsafe { write_at(self.raw.as_mut_ptr(), 312, s) };
    }
    pub fn set_background_color(&mut self, argb: u32) {
        unsafe { write_at(self.raw.as_mut_ptr(), 344, argb) };
    }
    pub fn set_disable_signal_handlers(&mut self, v: bool) {
        unsafe { write_at(self.raw.as_mut_ptr(), 436, v as c_int) };
    }
}

#[repr(C, align(8))]
pub struct CefWindowInfo {
    pub raw: [u8; 88],
}

impl CefWindowInfo {
    pub fn new_windowless() -> Self {
        let mut s = Self { raw: [0; 88] };
        unsafe {
            write_at(s.raw.as_mut_ptr(), 0, std::mem::size_of::<Self>());
            write_at(s.raw.as_mut_ptr(), 56, 1 as c_int); // windowless_rendering_enabled
            write_at(s.raw.as_mut_ptr(), 60, 0 as c_int); // shared_texture_enabled
            write_at(s.raw.as_mut_ptr(), 64, 0 as c_int); // external_begin_frame_enabled
            write_at(s.raw.as_mut_ptr(), 80, CEF_RUNTIME_STYLE_ALLOY); // runtime_style
        }
        s
    }
}

#[repr(C, align(8))]
pub struct CefBrowserSettings {
    pub raw: [u8; 264],
}

impl CefBrowserSettings {
    pub fn new(frame_rate: c_int, background_color: u32) -> Self {
        let mut s = Self { raw: [0; 264] };
        unsafe {
            write_at(s.raw.as_mut_ptr(), 0, std::mem::size_of::<Self>());
            write_at(s.raw.as_mut_ptr(), 8, frame_rate);
            write_at(s.raw.as_mut_ptr(), 248, background_color);
        }
        s
    }
}

// ---------- Ref-Counted Client-Implemented Structs ----------

/// Generic heap-allocated CEF ref-counted wrapper whose C header is at offset 0.
#[repr(C)]
pub struct CefObj<const N: usize, T> {
    pub raw: [u8; N],
    pub refs: AtomicIsize,
    pub state: T,
}

unsafe extern "C" fn obj_add_ref<const N: usize, T>(base: *mut CefBaseRefCounted) {
    let obj = base as *mut CefObj<N, T>;
    unsafe { (*obj).refs.fetch_add(1, Ordering::Relaxed) };
}

unsafe extern "C" fn obj_release<const N: usize, T>(base: *mut CefBaseRefCounted) -> c_int {
    let obj = base as *mut CefObj<N, T>;
    if unsafe { (*obj).refs.fetch_sub(1, Ordering::AcqRel) } == 1 {
        unsafe { drop(Box::from_raw(obj)) };
        1
    } else {
        0
    }
}

unsafe extern "C" fn obj_has_one_ref<const N: usize, T>(base: *mut CefBaseRefCounted) -> c_int {
    let obj = base as *mut CefObj<N, T>;
    (unsafe { (*obj).refs.load(Ordering::Acquire) } == 1) as c_int
}

unsafe extern "C" fn obj_has_at_least_one_ref<const N: usize, T>(
    base: *mut CefBaseRefCounted,
) -> c_int {
    let obj = base as *mut CefObj<N, T>;
    (unsafe { (*obj).refs.load(Ordering::Acquire) } >= 1) as c_int
}

impl<const N: usize, T> CefObj<N, T> {
    pub fn alloc(state: T) -> *mut Self {
        let mut obj = Box::new(Self {
            raw: [0; N],
            refs: AtomicIsize::new(1),
            state,
        });
        let base = CefBaseRefCounted {
            size: N,
            add_ref: Some(obj_add_ref::<N, T>),
            release: Some(obj_release::<N, T>),
            has_one_ref: Some(obj_has_one_ref::<N, T>),
            has_at_least_one_ref: Some(obj_has_at_least_one_ref::<N, T>),
        };
        unsafe { write_at(obj.raw.as_mut_ptr(), 0, base) };
        Box::into_raw(obj)
    }

    pub unsafe fn set_fn<F>(&mut self, offset: usize, func: F) {
        unsafe { write_at(self.raw.as_mut_ptr(), offset, func) };
    }
}

pub const SIZE_APP: usize = 80;
pub const OFF_APP_ON_BEFORE_CMDLINE: usize = 40;

pub const SIZE_CLIENT: usize = 192;
pub const OFF_CLIENT_GET_DISPLAY: usize = 72;
pub const OFF_CLIENT_GET_JSDIALOG: usize = 128;
pub const OFF_CLIENT_GET_DOWNLOAD: usize = 80;
pub const OFF_CLIENT_GET_LIFE_SPAN: usize = 144;
pub const OFF_CLIENT_GET_LOAD: usize = 152;
pub const OFF_CLIENT_GET_RENDER: usize = 168;
pub const OFF_CLIENT_GET_REQUEST: usize = 176;

pub const SIZE_RENDER_HANDLER: usize = 176;
pub const OFF_RENDER_GET_VIEW_RECT: usize = 56;
pub const OFF_RENDER_GET_SCREEN_INFO: usize = 72;
pub const OFF_RENDER_ON_POPUP_SHOW: usize = 80;
pub const OFF_RENDER_ON_POPUP_SIZE: usize = 88;
pub const OFF_RENDER_ON_PAINT: usize = 96;

pub const SIZE_LIFE_SPAN_HANDLER: usize = 88;
pub const OFF_LIFE_SPAN_ON_BEFORE_POPUP: usize = 40;
pub const OFF_LIFE_SPAN_ON_AFTER_CREATED: usize = 64;
pub const OFF_LIFE_SPAN_ON_BEFORE_CLOSE: usize = 80;

pub const SIZE_LOAD_HANDLER: usize = 72;
pub const OFF_LOAD_ON_LOADING_STATE: usize = 40;
pub const OFF_LOAD_ON_LOAD_START: usize = 48;
pub const OFF_LOAD_ON_LOAD_END: usize = 56;
pub const OFF_LOAD_ON_LOAD_ERROR: usize = 64;

pub const SIZE_DISPLAY_HANDLER: usize = 144;
pub const OFF_DISPLAY_ON_ADDRESS: usize = 40;
pub const OFF_DISPLAY_ON_TITLE: usize = 48;
pub const OFF_DISPLAY_ON_CONSOLE: usize = 88;
pub const OFF_DISPLAY_ON_CURSOR: usize = 112;

pub const SIZE_REQUEST_HANDLER: usize = 128;
pub const OFF_REQUEST_ON_BEFORE_BROWSE: usize = 40;

// cef_jsdialog_handler_t: on_jsdialog, on_before_unload_dialog, on_reset_dialog_state, on_dialog_closed.
pub const SIZE_JSDIALOG_HANDLER: usize = 72;
pub const OFF_JSDIALOG_ON_JSDIALOG: usize = 40;
pub const OFF_JSDIALOG_ON_BEFORE_UNLOAD: usize = 48;
pub const OFF_JSDIALOG_ON_RESET: usize = 56;
pub const OFF_JSDIALOG_ON_CLOSED: usize = 64;
// cef_download_handler_t: can_download, on_before_download, on_download_updated.
pub const SIZE_DOWNLOAD_HANDLER: usize = 64;
pub const OFF_DOWNLOAD_ON_BEFORE: usize = 48;
pub const OFF_DOWNLOAD_ON_UPDATED: usize = 56;

pub const SIZE_DEVTOOLS_OBSERVER: usize = 80;
pub const OFF_DEVTOOLS_ON_MESSAGE: usize = 40;

pub const SIZE_TASK: usize = 48;
pub const OFF_TASK_EXECUTE: usize = 40;

// ---------- CEF-Owned Ref-Counted Helper Calls ----------

#[inline]
pub unsafe fn cef_add_ref(obj: *mut c_void) {
    if obj.is_null() {
        return;
    }
    let base = unsafe { &*(obj as *const CefBaseRefCounted) };
    if let Some(f) = base.add_ref {
        unsafe { f(obj as *mut CefBaseRefCounted) };
    }
}

#[inline]
pub unsafe fn cef_release(obj: *mut c_void) {
    if obj.is_null() {
        return;
    }
    let base = unsafe { &*(obj as *const CefBaseRefCounted) };
    if let Some(f) = base.release {
        unsafe { f(obj as *mut CefBaseRefCounted) };
    }
}

// CommandLine methods (size 208)
pub unsafe fn cmdline_append_switch(cmd: *mut c_void, name: *const CefString) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefString) =
        unsafe { read_at(cmd as *const u8, 152) };
    unsafe { f(cmd, name) };
}

pub unsafe fn cmdline_append_switch_with_value(
    cmd: *mut c_void,
    name: *const CefString,
    value: *const CefString,
) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefString, *const CefString) =
        unsafe { read_at(cmd as *const u8, 160) };
    unsafe { f(cmd, name, value) };
}

// Browser methods (size 208)
pub unsafe fn browser_get_host(browser: *mut c_void) -> *mut c_void {
    let f: unsafe extern "C" fn(*mut c_void) -> *mut c_void =
        unsafe { read_at(browser as *const u8, 48) };
    unsafe { f(browser) }
}

pub unsafe fn browser_can_go_back(browser: *mut c_void) -> bool {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int =
        unsafe { read_at(browser as *const u8, 56) };
    unsafe { f(browser) != 0 }
}

pub unsafe fn browser_go_back(browser: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(browser as *const u8, 64) };
    unsafe { f(browser) };
}

pub unsafe fn browser_can_go_forward(browser: *mut c_void) -> bool {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int =
        unsafe { read_at(browser as *const u8, 72) };
    unsafe { f(browser) != 0 }
}

pub unsafe fn browser_go_forward(browser: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(browser as *const u8, 80) };
    unsafe { f(browser) };
}

pub unsafe fn browser_reload(browser: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(browser as *const u8, 96) };
    unsafe { f(browser) };
}

pub unsafe fn browser_reload_ignore_cache(browser: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(browser as *const u8, 104) };
    unsafe { f(browser) };
}

pub unsafe fn browser_stop_load(browser: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(browser as *const u8, 112) };
    unsafe { f(browser) };
}

pub unsafe fn browser_get_main_frame(browser: *mut c_void) -> *mut c_void {
    let f: unsafe extern "C" fn(*mut c_void) -> *mut c_void =
        unsafe { read_at(browser as *const u8, 152) };
    unsafe { f(browser) }
}

// BrowserHost methods (size 584)
pub unsafe fn host_close_browser(host: *mut c_void, force: bool) {
    let f: unsafe extern "C" fn(*mut c_void, c_int) = unsafe { read_at(host as *const u8, 48) };
    unsafe { f(host, force as c_int) };
}

pub unsafe fn host_set_focus(host: *mut c_void, focus: bool) {
    let f: unsafe extern "C" fn(*mut c_void, c_int) = unsafe { read_at(host as *const u8, 72) };
    unsafe { f(host, focus as c_int) };
}

pub unsafe fn host_show_dev_tools(
    host: *mut c_void,
    window_info: *const CefWindowInfo,
    client: *mut c_void,
    settings: *const CefBrowserSettings,
    inspect_at: *const CefPoint,
) {
    let f: unsafe extern "C" fn(
        *mut c_void,
        *const CefWindowInfo,
        *mut c_void,
        *const CefBrowserSettings,
        *const CefPoint,
    ) = unsafe { read_at(host as *const u8, 224) };
    unsafe { f(host, window_info, client, settings, inspect_at) };
}

pub unsafe fn host_set_zoom_level(host: *mut c_void, level: f64) {
    let f: unsafe extern "C" fn(*mut c_void, f64) = unsafe { read_at(host as *const u8, 160) };
    unsafe { f(host, level) };
}

pub unsafe fn host_close_dev_tools(host: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(host as *const u8, 232) };
    unsafe { f(host) };
}

pub unsafe fn host_send_dev_tools_message(host: *mut c_void, msg: &[u8]) -> bool {
    let f: unsafe extern "C" fn(*mut c_void, *const c_void, usize) -> c_int =
        unsafe { read_at(host as *const u8, 248) };
    unsafe { f(host, msg.as_ptr() as *const c_void, msg.len()) != 0 }
}

pub unsafe fn host_add_dev_tools_observer(host: *mut c_void, observer: *mut c_void) -> *mut c_void {
    let f: unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void =
        unsafe { read_at(host as *const u8, 264) };
    unsafe { f(host, observer) }
}

pub unsafe fn host_was_resized(host: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(host as *const u8, 304) };
    unsafe { f(host) };
}

pub unsafe fn host_was_hidden(host: *mut c_void, hidden: bool) {
    let f: unsafe extern "C" fn(*mut c_void, c_int) = unsafe { read_at(host as *const u8, 312) };
    unsafe { f(host, hidden as c_int) };
}

pub unsafe fn host_notify_screen_info_changed(host: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(host as *const u8, 320) };
    unsafe { f(host) };
}

pub unsafe fn host_invalidate(host: *mut c_void, element_type: c_int) {
    let f: unsafe extern "C" fn(*mut c_void, c_int) = unsafe { read_at(host as *const u8, 328) };
    unsafe { f(host, element_type) };
}

pub unsafe fn host_send_key_event(host: *mut c_void, ev: *const CefKeyEvent) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefKeyEvent) =
        unsafe { read_at(host as *const u8, 344) };
    unsafe { f(host, ev) };
}

pub unsafe fn host_send_mouse_click_event(
    host: *mut c_void,
    ev: *const CefMouseEvent,
    button: c_int,
    mouse_up: bool,
    click_count: c_int,
) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefMouseEvent, c_int, c_int, c_int) =
        unsafe { read_at(host as *const u8, 352) };
    unsafe { f(host, ev, button, mouse_up as c_int, click_count) };
}

pub unsafe fn host_send_mouse_move_event(
    host: *mut c_void,
    ev: *const CefMouseEvent,
    mouse_leave: bool,
) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefMouseEvent, c_int) =
        unsafe { read_at(host as *const u8, 360) };
    unsafe { f(host, ev, mouse_leave as c_int) };
}

pub unsafe fn host_send_mouse_wheel_event(
    host: *mut c_void,
    ev: *const CefMouseEvent,
    delta_x: c_int,
    delta_y: c_int,
) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefMouseEvent, c_int, c_int) =
        unsafe { read_at(host as *const u8, 368) };
    unsafe { f(host, ev, delta_x, delta_y) };
}

// Frame methods (size 248)
pub unsafe fn frame_cut(frame: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(frame as *const u8, 64) };
    unsafe { f(frame) };
}

pub unsafe fn frame_copy(frame: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(frame as *const u8, 72) };
    unsafe { f(frame) };
}

pub unsafe fn frame_paste(frame: *mut c_void) {
    let f: unsafe extern "C" fn(*mut c_void) = unsafe { read_at(frame as *const u8, 80) };
    unsafe { f(frame) };
}

/// `cef_jsdialog_callback_t::cont(self, success, user_input)`, the one method after its base.
pub unsafe fn jsdialog_continue(callback: *mut c_void, success: bool, user_input: *const CefString) {
    let f: unsafe extern "C" fn(*mut c_void, c_int, *const CefString) =
        unsafe { read_at(callback as *const u8, size_of::<CefBaseRefCounted>()) };
    unsafe { f(callback, success as c_int, user_input) };
}

pub unsafe fn frame_load_url(frame: *mut c_void, url: *const CefString) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefString) =
        unsafe { read_at(frame as *const u8, 144) };
    unsafe { f(frame, url) };
}

pub unsafe fn frame_is_main(frame: *mut c_void) -> bool {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int =
        unsafe { read_at(frame as *const u8, 160) };
    unsafe { f(frame) != 0 }
}

pub unsafe fn frame_get_url(frame: *mut c_void) -> *mut CefString {
    let f: unsafe extern "C" fn(*mut c_void) -> *mut CefString =
        unsafe { read_at(frame as *const u8, 200) };
    unsafe { f(frame) }
}

// Request methods (size 216)
pub unsafe fn request_get_url(req: *mut c_void) -> *mut CefString {
    let f: unsafe extern "C" fn(*mut c_void) -> *mut CefString =
        unsafe { read_at(req as *const u8, 48) };
    unsafe { f(req) }
}

// DownloadItem methods (size 200; `is_paused` at 80 since API 14400)
pub unsafe fn download_is_complete(item: *mut c_void) -> bool {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int = unsafe { read_at(item as *const u8, 56) };
    unsafe { f(item) != 0 }
}

pub unsafe fn download_is_canceled(item: *mut c_void) -> bool {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int = unsafe { read_at(item as *const u8, 64) };
    unsafe { f(item) != 0 }
}

pub unsafe fn download_is_interrupted(item: *mut c_void) -> bool {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int = unsafe { read_at(item as *const u8, 72) };
    unsafe { f(item) != 0 }
}

/// `cef_download_interrupt_reason_t`, Chromium's own numbers.
pub unsafe fn download_interrupt_reason(item: *mut c_void) -> c_int {
    let f: unsafe extern "C" fn(*mut c_void) -> c_int = unsafe { read_at(item as *const u8, 88) };
    unsafe { f(item) }
}

pub unsafe fn download_total_bytes(item: *mut c_void) -> i64 {
    let f: unsafe extern "C" fn(*mut c_void) -> i64 = unsafe { read_at(item as *const u8, 112) };
    unsafe { f(item) }
}

pub unsafe fn download_received_bytes(item: *mut c_void) -> i64 {
    let f: unsafe extern "C" fn(*mut c_void) -> i64 = unsafe { read_at(item as *const u8, 120) };
    unsafe { f(item) }
}

pub unsafe fn download_full_path(item: *mut c_void) -> *mut CefString {
    let f: unsafe extern "C" fn(*mut c_void) -> *mut CefString =
        unsafe { read_at(item as *const u8, 144) };
    unsafe { f(item) }
}

pub unsafe fn download_id(item: *mut c_void) -> u32 {
    let f: unsafe extern "C" fn(*mut c_void) -> u32 = unsafe { read_at(item as *const u8, 152) };
    unsafe { f(item) }
}

pub unsafe fn download_url(item: *mut c_void) -> *mut CefString {
    let f: unsafe extern "C" fn(*mut c_void) -> *mut CefString =
        unsafe { read_at(item as *const u8, 160) };
    unsafe { f(item) }
}

// BeforeDownloadCallback methods (size 48)
pub unsafe fn before_download_continue(callback: *mut c_void, path: *const CefString) {
    let f: unsafe extern "C" fn(*mut c_void, *const CefString, c_int) =
        unsafe { read_at(callback as *const u8, 40) };
    unsafe { f(callback, path, 0) };
}

// ---------- Dynamically Loaded `libcef.so` Entry Points ----------

pub struct CefLib {
    pub api_hash: unsafe extern "C" fn(c_int, c_int) -> *const c_char,
    pub execute_process:
        unsafe extern "C" fn(*const CefMainArgs, *mut c_void, *mut c_void) -> c_int,
    pub initialize: unsafe extern "C" fn(
        *const CefMainArgs,
        *const CefSettings,
        *mut c_void,
        *mut c_void,
    ) -> c_int,
    pub run_message_loop: unsafe extern "C" fn(),
    pub quit_message_loop: unsafe extern "C" fn(),
    pub do_message_loop_work: unsafe extern "C" fn(),
    pub shutdown: unsafe extern "C" fn(),
    pub post_task: unsafe extern "C" fn(c_int, *mut c_void) -> c_int,
    pub create_browser: unsafe extern "C" fn(
        *const CefWindowInfo,
        *mut c_void,
        *const CefString,
        *const CefBrowserSettings,
        *mut c_void,
        *mut c_void,
    ) -> c_int,
    pub string_utf8_to_utf16:
        unsafe extern "C" fn(*const c_char, usize, *mut CefString) -> c_int,
    pub string_utf16_to_utf8:
        unsafe extern "C" fn(*const u16, usize, *mut CefStringUtf8) -> c_int,
    pub string_utf16_clear: unsafe extern "C" fn(*mut CefString),
    pub string_utf8_clear: unsafe extern "C" fn(*mut CefStringUtf8),
    pub string_userfree_utf16_free: unsafe extern "C" fn(*mut CefString),
}

unsafe impl Send for CefLib {}
unsafe impl Sync for CefLib {}

impl CefLib {
    pub fn load(cef_dir: &Path) -> Result<Self, String> {
        let lib_path = cef_dir.join("libcef.so");
        let c_path = CString::new(lib_path.to_string_lossy().as_bytes())
            .map_err(|_| "invalid libcef.so path".to_string())?;
        let handle = unsafe { dlopen(c_path.as_ptr(), RTLD_NOW | RTLD_LOCAL) };
        if handle.is_null() {
            let err = unsafe {
                let p = dlerror();
                if p.is_null() {
                    "unknown dlopen error".to_string()
                } else {
                    CStr::from_ptr(p).to_string_lossy().into_owned()
                }
            };
            return Err(format!("dlopen({}) failed: {err}", lib_path.display()));
        }
        macro_rules! sym {
            ($name:literal) => {{
                let cname = CString::new($name).unwrap();
                let ptr = unsafe { dlsym(handle, cname.as_ptr()) };
                if ptr.is_null() {
                    return Err(format!("missing CEF symbol {}", $name));
                }
                unsafe { std::mem::transmute(ptr) }
            }};
        }
        let lib = Self {
            api_hash: sym!("cef_api_hash"),
            execute_process: sym!("cef_execute_process"),
            initialize: sym!("cef_initialize"),
            run_message_loop: sym!("cef_run_message_loop"),
            quit_message_loop: sym!("cef_quit_message_loop"),
            do_message_loop_work: sym!("cef_do_message_loop_work"),
            shutdown: sym!("cef_shutdown"),
            post_task: sym!("cef_post_task"),
            create_browser: sym!("cef_browser_host_create_browser"),
            string_utf8_to_utf16: sym!("cef_string_utf8_to_utf16"),
            string_utf16_to_utf8: sym!("cef_string_utf16_to_utf8"),
            string_utf16_clear: sym!("cef_string_utf16_clear"),
            string_utf8_clear: sym!("cef_string_utf8_clear"),
            string_userfree_utf16_free: sym!("cef_string_userfree_utf16_free"),
        };
        // CEF 133+ requires configuring the API version via cef_api_hash before
        // calling any other CEF entry point.
        unsafe { (lib.api_hash)(CEF_API_VERSION_15600, 0) };
        Ok(lib)
    }

    pub fn to_cef_string(&self, s: &str) -> CefString {
        let mut out = CefString::default();
        if !s.is_empty() {
            unsafe {
                (self.string_utf8_to_utf16)(s.as_ptr() as *const c_char, s.len(), &mut out);
            }
        }
        out
    }

    pub fn clear_cef_string(&self, s: &mut CefString) {
        unsafe { (self.string_utf16_clear)(s) };
    }

    pub fn from_cef_string(&self, s: *const CefString) -> String {
        if s.is_null() {
            return String::new();
        }
        let sr = unsafe { &*s };
        if sr.str.is_null() || sr.length == 0 {
            return String::new();
        }
        let slice = unsafe { std::slice::from_raw_parts(sr.str, sr.length) };
        String::from_utf16_lossy(slice)
    }

    pub fn take_userfree_string(&self, s: *mut CefString) -> String {
        if s.is_null() {
            return String::new();
        }
        let out = self.from_cef_string(s);
        unsafe { (self.string_userfree_utf16_free)(s) };
        out
    }
}

/// Map CEF's `cef_cursor_type_t` to Kavex's compact cursor code.
pub fn cursor_code_from_cef(cef_type: c_int) -> u8 {
    use super::native_common::*;
    match cef_type {
        1 => CURSOR_CROSSHAIR,
        2 => CURSOR_HAND,
        3 => CURSOR_IBEAM,
        4 | 34 => CURSOR_WAIT,
        6 | 10 | 14 | 18 => CURSOR_EW,
        7 | 11 | 15 | 19 => CURSOR_NS,
        8 | 12 | 16 => CURSOR_NESW,
        9 | 13 | 17 => CURSOR_NWSE,
        29 | 41 | 42 => CURSOR_MOVE,
        35 | 38 => CURSOR_NOT_ALLOWED,
        _ => CURSOR_DEFAULT,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::mem::{align_of, offset_of, size_of};

    #[test]
    fn cef_156_struct_layouts_match_gcc_probe() {
        assert_eq!(size_of::<CefBaseRefCounted>(), 40);
        assert_eq!(size_of::<CefString>(), 24);
        assert_eq!(size_of::<CefRect>(), 16);
        assert_eq!(size_of::<CefPoint>(), 8);
        assert_eq!(size_of::<CefMainArgs>(), 16);
        assert_eq!(size_of::<CefSettings>(), 496);
        assert_eq!(align_of::<CefSettings>(), 8);
        assert_eq!(size_of::<CefWindowInfo>(), 88);
        assert_eq!(size_of::<CefBrowserSettings>(), 264);
        assert_eq!(size_of::<CefScreenInfo>(), 56);
        assert_eq!(offset_of!(CefScreenInfo, device_scale_factor), 8);
        assert_eq!(offset_of!(CefScreenInfo, rect), 24);
        assert_eq!(offset_of!(CefScreenInfo, available_rect), 40);
        assert_eq!(size_of::<CefMouseEvent>(), 12);
        assert_eq!(size_of::<CefKeyEvent>(), 40);
        assert_eq!(offset_of!(CefKeyEvent, character), 28);
        assert_eq!(offset_of!(CefKeyEvent, unmodified_character), 30);
        assert_eq!(offset_of!(CefKeyEvent, focus_on_editable_field), 32);
        // CefClient's getters in header order: jsdialog is the 12th, between permission and keyboard.
        assert_eq!(OFF_CLIENT_GET_JSDIALOG, OFF_CLIENT_GET_DISPLAY + 7 * 8);
        assert_eq!(OFF_CLIENT_GET_JSDIALOG + 2 * 8, OFF_CLIENT_GET_LIFE_SPAN);
        assert_eq!(SIZE_JSDIALOG_HANDLER, OFF_JSDIALOG_ON_CLOSED + 8);
    }
}
