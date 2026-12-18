//! Native Linux Chromium Embedded Framework (CEF 156) Off-Screen Rendering
//! backend for Kavex.
//!
//! Architecture:
//! - Isolated `kavex --cef-helper` host process dynamically loads `libcef.so`
//!   (plus CEF renderer/GPU/utility subprocesses via `--type=*`).
//! - Zero symbol/thread/Vulkan conflicts with GPUI's main process.
//! - 60 FPS `CefRenderHandler::on_paint` writes only dirty BGRA rectangles into
//!   a double-buffered `memfd_create` shared memory region and notifies the
//!   main process over an `AF_UNIX` `socketpair` (~40 bytes/frame).
//! - GPUI's `WgpuRenderer` uploads only the dirty rects directly into a
//!   persistent `Bgra8Unorm` `wgpu::Texture` (`PrimitiveBatch::Surfaces`),
//!   preserving full Wayland + X11 + headless Vulkan compatibility and exact
//!   GPUI overlay z-ordering (Design Mode pins, annotations, modals, `kavex shot`).
//! - Full in-process DevTools Protocol (`SendDevToolsMessage`), `read_page.js`
//!   Design Mode inspection, docked Chromium DevTools, and zero-flash BGRA
//!   evidence PNG cropping.

use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::{CString, c_char, c_int, c_void};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::ptr;
use std::rc::Rc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering::Relaxed};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use gpui::{App, Window};
use gpui_linux::native_surface::{self, DirtyRect};
use serde_json::{Value, json};

use super::cef_ffi::*;
use super::native_common::{
    LOCAL_ERROR, MAX_ANNOTATIONS, MAX_RECORDS, READ_PAGE_JS, SELECT_ALL_JS, STYLE_FIELDS,
    cdp_modifier_mask, crop_bgra_to_css_rect, next_evidence_filename, normalize_url, now_ms, rect_key,
    scheme_for, scheme_media,
};
use super::{EmulationState, FrameUpdate, Session, Viewport, find, local_address};

const TAG_JSON: u8 = 1;
const TAG_SHM_FD: u8 = 2;
const TAG_FRAME: u8 = 3;
const MAX_IPC_PAYLOAD: usize = 32 * 1024 * 1024;
const OPAQUE_BG: u32 = 0xFF0E_1015;

// ============================================================================
// Discovery & Public Status
// ============================================================================

static CEF_DIR_CACHE: OnceLock<Option<PathBuf>> = OnceLock::new();
static ENABLED_CACHE: OnceLock<bool> = OnceLock::new();

pub(crate) fn find_cef_dir() -> Option<&'static PathBuf> {
    CEF_DIR_CACHE
        .get_or_init(|| {
            if let Ok(env_dir) = std::env::var("KAVEX_CEF_DIR") {
                let p = PathBuf::from(env_dir.trim());
                if p.join("libcef.so").is_file() {
                    return Some(p);
                }
            }
            let mut candidates: Vec<PathBuf> = Vec::new();
            if let Ok(exe) = std::env::current_exe()
                && let Some(dir) = exe.parent()
            {
                candidates.push(dir.join("browser-helper").join("cef"));
                candidates.push(dir.join("cef"));
            }
            let app_dir = crate::mods::app_dir();
            candidates.push(app_dir.join("browser-helper").join("cef"));
            candidates.push(PathBuf::from("/usr/lib/kavex/browser-helper/cef"));
            candidates.push(PathBuf::from("browser-helper/cef"));
            candidates.into_iter().find(|p| p.join("libcef.so").is_file())
        })
        .as_ref()
}

pub(crate) fn is_enabled() -> bool {
    *ENABLED_CACHE.get_or_init(|| {
        if env_forces_helper() {
            return false;
        }
        find_cef_dir().is_some()
    })
}

fn env_forces_helper() -> bool {
    std::env::var("KAVEX_BROWSER_BACKEND").is_ok_and(|v| {
        let v = v.trim();
        v.eq_ignore_ascii_case("helper")
            || v.eq_ignore_ascii_case("playwright")
            || v.eq_ignore_ascii_case("chromium")
    })
}

pub(crate) fn unavailable_reason() -> Option<String> {
    if env_forces_helper() {
        return Some("Browser helper is not installed (KAVEX_BROWSER_BACKEND=helper is set).".into());
    }
    if find_cef_dir().is_none() {
        return Some("Native browser unavailable: CEF runtime (libcef.so) is not installed.".into());
    }
    None
}

pub(crate) fn attach_window(_window: &Window, _cx: &mut App) {
    // Linux renders CEF directly into GPUI's WGPU scene via `paint_native_surface_texture`.
}

// ============================================================================
// Low-level Unix Socket Framing + SCM_RIGHTS + Shared Memory
// ============================================================================

fn write_all_fd(fd: c_int, mut buf: &[u8]) -> Result<(), String> {
    while !buf.is_empty() {
        let n = unsafe { write(fd, buf.as_ptr() as *const c_void, buf.len()) };
        if n > 0 {
            buf = &buf[n as usize..];
        } else {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(format!("ipc write failed: {err}"));
        }
    }
    Ok(())
}

fn read_exact_fd(fd: c_int, mut buf: &mut [u8]) -> Result<(), String> {
    while !buf.is_empty() {
        let n = unsafe { read(fd, buf.as_mut_ptr() as *mut c_void, buf.len()) };
        if n > 0 {
            buf = &mut buf[n as usize..];
        } else if n == 0 {
            return Err("ipc closed".into());
        } else {
            let err = std::io::Error::last_os_error();
            if err.kind() == std::io::ErrorKind::Interrupted {
                continue;
            }
            return Err(format!("ipc read failed: {err}"));
        }
    }
    Ok(())
}

#[inline]
const fn cmsg_align(len: usize) -> usize {
    (len + std::mem::size_of::<usize>() - 1) & !(std::mem::size_of::<usize>() - 1)
}

#[repr(C, align(8))]
struct CmsgBuf([u8; 64]);

fn send_frame(fd: c_int, tag: u8, payload: &[u8], attach_fd: Option<c_int>) -> Result<(), String> {
    let mut packet = Vec::with_capacity(5 + payload.len());
    packet.push(tag);
    packet.extend_from_slice(&(payload.len() as u32).to_le_bytes());
    packet.extend_from_slice(payload);

    let Some(send_fd) = attach_fd else {
        return write_all_fd(fd, &packet);
    };

    // Send the first chunk with SCM_RIGHTS so the receiver gets `send_fd`
    // aligned to `tag`, then write any remaining bytes normally.
    let mut cbuf = CmsgBuf([0u8; 64]);
    let cmsg_hdr_len = cmsg_align(std::mem::size_of::<Cmsghdr>());
    let cmsg_len = cmsg_hdr_len + std::mem::size_of::<c_int>();
    let cmsg_space = cmsg_align(cmsg_len);
    unsafe {
        let cmsg = cbuf.0.as_mut_ptr() as *mut Cmsghdr;
        (*cmsg).cmsg_len = cmsg_len;
        (*cmsg).cmsg_level = SOL_SOCKET;
        (*cmsg).cmsg_type = SCM_RIGHTS;
        ptr::write_unaligned(cbuf.0.as_mut_ptr().add(cmsg_hdr_len) as *mut c_int, send_fd);
    }

    let mut iov = Iovec {
        iov_base: packet.as_mut_ptr() as *mut c_void,
        iov_len: packet.len(),
    };
    let msg = Msghdr {
        msg_name: ptr::null_mut(),
        msg_namelen: 0,
        _pad0: 0,
        msg_iov: &mut iov,
        msg_iovlen: 1,
        msg_control: cbuf.0.as_mut_ptr() as *mut c_void,
        msg_controllen: cmsg_space,
        msg_flags: 0,
        _pad1: 0,
    };
    let sent = loop {
        let n = unsafe { sendmsg(fd, &msg, 0) };
        if n >= 0 {
            break n as usize;
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(format!("ipc sendmsg failed: {err}"));
    };
    if sent < packet.len() {
        write_all_fd(fd, &packet[sent..])?;
    }
    Ok(())
}

fn recv_frame(fd: c_int) -> Result<(u8, Vec<u8>, Option<c_int>), String> {
    let mut tag_byte = [0u8; 1];
    let mut cbuf = CmsgBuf([0u8; 64]);
    let mut iov = Iovec {
        iov_base: tag_byte.as_mut_ptr() as *mut c_void,
        iov_len: 1,
    };
    let mut msg = Msghdr {
        msg_name: ptr::null_mut(),
        msg_namelen: 0,
        _pad0: 0,
        msg_iov: &mut iov,
        msg_iovlen: 1,
        msg_control: cbuf.0.as_mut_ptr() as *mut c_void,
        msg_controllen: cbuf.0.len(),
        msg_flags: 0,
        _pad1: 0,
    };
    loop {
        let n = unsafe { recvmsg(fd, &mut msg, 0) };
        if n > 0 {
            break;
        }
        if n == 0 {
            return Err("ipc eof".into());
        }
        let err = std::io::Error::last_os_error();
        if err.kind() == std::io::ErrorKind::Interrupted {
            continue;
        }
        return Err(format!("ipc recvmsg failed: {err}"));
    }

    let mut received_fd = None;
    let cmsg_hdr_len = cmsg_align(std::mem::size_of::<Cmsghdr>());
    if msg.msg_controllen >= cmsg_hdr_len + std::mem::size_of::<c_int>() {
        unsafe {
            let cmsg = cbuf.0.as_ptr() as *const Cmsghdr;
            if (*cmsg).cmsg_level == SOL_SOCKET
                && (*cmsg).cmsg_type == SCM_RIGHTS
                && (*cmsg).cmsg_len >= cmsg_hdr_len + std::mem::size_of::<c_int>()
            {
                let f = ptr::read_unaligned(cbuf.0.as_ptr().add(cmsg_hdr_len) as *const c_int);
                received_fd = Some(f);
            }
        }
    }

    let mut len_buf = [0u8; 4];
    read_exact_fd(fd, &mut len_buf)?;
    let len = u32::from_le_bytes(len_buf) as usize;
    if len > MAX_IPC_PAYLOAD {
        if let Some(f) = received_fd {
            unsafe { close(f) };
        }
        return Err(format!("ipc frame too large: {len}"));
    }
    let mut payload = vec![0u8; len];
    read_exact_fd(fd, &mut payload)?;
    Ok((tag_byte[0], payload, received_fd))
}

struct ShmMapping {
    ptr: *mut u8,
    len: usize,
    fd: c_int,
    width: u32,
    height: u32,
}

unsafe impl Send for ShmMapping {}

impl ShmMapping {
    fn create_rw(name: &str, width: u32, height: u32) -> Result<Self, String> {
        let frame_bytes = (width as usize)
            .checked_mul(height as usize)
            .and_then(|n| n.checked_mul(4))
            .ok_or_else(|| "shm size overflow".to_string())?;
        let total = frame_bytes
            .checked_mul(2)
            .ok_or_else(|| "shm double-buffer overflow".to_string())?;
        let cname = CString::new(name).unwrap_or_else(|_| CString::new("kavex-cef").unwrap());
        let fd = unsafe { memfd_create(cname.as_ptr(), MFD_CLOEXEC) };
        if fd < 0 {
            return Err(format!("memfd_create failed: {}", std::io::Error::last_os_error()));
        }
        if unsafe { ftruncate(fd, total as i64) } != 0 {
            let err = std::io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(format!("ftruncate failed: {err}"));
        }
        let ptr = unsafe { mmap(ptr::null_mut(), total, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0) };
        if ptr == MAP_FAILED {
            let err = std::io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(format!("mmap rw failed: {err}"));
        }
        Ok(Self {
            ptr: ptr as *mut u8,
            len: total,
            fd,
            width,
            height,
        })
    }

    fn map_ro(fd: c_int, len: usize, width: u32, height: u32) -> Result<Self, String> {
        let ptr = unsafe { mmap(ptr::null_mut(), len, PROT_READ, MAP_SHARED, fd, 0) };
        if ptr == MAP_FAILED {
            let err = std::io::Error::last_os_error();
            unsafe { close(fd) };
            return Err(format!("mmap ro failed: {err}"));
        }
        Ok(Self {
            ptr: ptr as *mut u8,
            len,
            fd,
            width,
            height,
        })
    }

    #[inline]
    fn slot_mut(&mut self, slot: usize) -> &mut [u8] {
        let frame_bytes = (self.width as usize) * (self.height as usize) * 4;
        let off = slot * frame_bytes;
        unsafe { std::slice::from_raw_parts_mut(self.ptr.add(off), frame_bytes) }
    }

    #[inline]
    fn slot_ref(&self, slot: usize) -> &[u8] {
        let frame_bytes = (self.width as usize) * (self.height as usize) * 4;
        let off = slot * frame_bytes;
        unsafe { std::slice::from_raw_parts(self.ptr.add(off), frame_bytes) }
    }
}

impl Drop for ShmMapping {
    fn drop(&mut self) {
        if !self.ptr.is_null() && self.len > 0 {
            unsafe { munmap(self.ptr as *mut c_void, self.len) };
        }
        if self.fd >= 0 {
            unsafe { close(self.fd) };
        }
    }
}

// ============================================================================
// Main-Process Client Side (runs inside Kavex GPUI process)
// ============================================================================

struct SurfaceKey {
    session: String,
    dock: bool,
}

struct ClientInner {
    fd: c_int,
    write_lock: Mutex<()>,
    child: Mutex<Child>,
    pending: Mutex<HashMap<u64, async_channel::Sender<Result<Value, String>>>>,
    alive: AtomicBool,
    fatal_error: Mutex<Option<String>>,
}

impl ClientInner {
    fn disconnect_error(&self) -> String {
        self.fatal_error
            .lock()
            .unwrap()
            .clone()
            .unwrap_or_else(|| "CEF browser helper disconnected".into())
    }

    fn send_json(&self, v: &Value) -> Result<(), String> {
        if !self.alive.load(Relaxed) {
            return Err(self.disconnect_error());
        }
        let bytes = serde_json::to_vec(v).map_err(|e| e.to_string())?;
        let _guard = self.write_lock.lock().unwrap();
        send_frame(self.fd, TAG_JSON, &bytes, None)
    }
}

impl Drop for ClientInner {
    fn drop(&mut self) {
        if self.fd >= 0 {
            unsafe { close(self.fd) };
        }
    }
}

static CLIENT: Mutex<Option<Arc<ClientInner>>> = Mutex::new(None);
static NEXT_REQ_ID: AtomicU64 = AtomicU64::new(1);
static NEXT_SURFACE_ID: AtomicU64 = AtomicU64::new(1);
static SURFACE_IDS: OnceLock<Mutex<HashMap<(String, bool), u64>>> = OnceLock::new();
static SURFACE_OWNERS: OnceLock<Mutex<HashMap<u64, SurfaceKey>>> = OnceLock::new();
static LAST_LAYOUTS: OnceLock<Mutex<HashMap<(String, bool), (u32, u32, u32)>>> = OnceLock::new();

fn surface_ids() -> &'static Mutex<HashMap<(String, bool), u64>> {
    SURFACE_IDS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn surface_owners() -> &'static Mutex<HashMap<u64, SurfaceKey>> {
    SURFACE_OWNERS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_layouts() -> &'static Mutex<HashMap<(String, bool), (u32, u32, u32)>> {
    LAST_LAYOUTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn get_or_assign_surface_id(session_key: &str, dock: bool) -> u64 {
    let mut ids = surface_ids().lock().unwrap();
    if let Some(&id) = ids.get(&(session_key.to_owned(), dock)) {
        return id;
    }
    let id = NEXT_SURFACE_ID.fetch_add(1, Relaxed);
    ids.insert((session_key.to_owned(), dock), id);
    surface_owners().lock().unwrap().insert(
        id,
        SurfaceKey {
            session: session_key.to_owned(),
            dock,
        },
    );
    id
}

fn lookup_surface_id(session_key: &str, dock: bool) -> Option<u64> {
    surface_ids()
        .lock()
        .unwrap()
        .get(&(session_key.to_owned(), dock))
        .copied()
}

pub(crate) fn surface_id(session_key: &str, dock: bool) -> Option<u64> {
    let id = lookup_surface_id(session_key, dock)?;
    native_surface::has_surface(id).then_some(id)
}

pub(crate) fn surface_ready(session_key: &str, dock: bool) -> bool {
    surface_id(session_key, dock).is_some()
}

fn ensure_client(start: bool) -> Result<Option<Arc<ClientInner>>, String> {
    let mut slot = CLIENT.lock().unwrap();
    if let Some(existing) = slot.as_ref() {
        if existing.alive.load(Relaxed) {
            return Ok(Some(existing.clone()));
        }
        *slot = None;
    }
    if !start {
        return Ok(None);
    }
    let cef_dir = find_cef_dir().ok_or_else(|| "CEF runtime directory not found".to_string())?;
    let exe = std::env::var_os("KAVEX_CEF_HELPER_BIN")
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .or_else(|| std::env::current_exe().ok())
        .ok_or_else(|| "cannot resolve kavex executable path".to_string())?;
    let profile = crate::mods::app_dir().join("browser").join("cef-profile");
    let _ = std::fs::create_dir_all(&profile);

    let mut fds = [-1 as c_int; 2];
    if unsafe { socketpair(AF_UNIX, SOCK_STREAM, 0, fds.as_mut_ptr()) } != 0 {
        return Err(format!("socketpair failed: {}", std::io::Error::last_os_error()));
    }
    let parent_fd = fds[0];
    let child_fd = fds[1];
    unsafe { fcntl(parent_fd, F_SETFD, FD_CLOEXEC) };

    let mut ld_path = cef_dir.to_string_lossy().into_owned();
    if let Ok(existing) = std::env::var("LD_LIBRARY_PATH")
        && !existing.is_empty()
    {
        ld_path.push(':');
        ld_path.push_str(&existing);
    }

    let mut cmd = Command::new(&exe);
    cmd.arg("--cef-helper")
        .arg("--cef-dir")
        .arg(cef_dir)
        .arg("--profile")
        .arg(&profile)
        .arg("--ipc-fd")
        .arg(child_fd.to_string())
        .env("KAVEX_CEF_DIR", cef_dir)
        .env("LD_LIBRARY_PATH", &ld_path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::inherit());

    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => {
            unsafe {
                close(parent_fd);
                close(child_fd);
            }
            return Err(format!("spawn --cef-helper failed: {e}"));
        }
    };
    unsafe { close(child_fd) };

    let client = Arc::new(ClientInner {
        fd: parent_fd,
        write_lock: Mutex::new(()),
        child: Mutex::new(child),
        pending: Mutex::new(HashMap::new()),
        alive: AtomicBool::new(true),
        fatal_error: Mutex::new(None),
    });
    *slot = Some(client.clone());

    let reader_client = client.clone();
    std::thread::Builder::new()
        .name("kavex-cef-ipc".into())
        .spawn(move || client_reader_loop(reader_client))
        .ok();

    Ok(Some(client))
}

fn client_reader_loop(client: Arc<ClientInner>) {
    let mut shm_maps: HashMap<u64, ShmMapping> = HashMap::new();
    let mut dirty_buf: Vec<DirtyRect> = Vec::with_capacity(16);

    loop {
        let Ok((tag, payload, opt_fd)) = recv_frame(client.fd) else {
            break;
        };
        match tag {
            TAG_SHM_FD => {
                if payload.len() >= 24
                    && let Some(fd) = opt_fd
                {
                    let sid = u64::from_le_bytes(payload[0..8].try_into().unwrap());
                    let w = u32::from_le_bytes(payload[8..12].try_into().unwrap());
                    let h = u32::from_le_bytes(payload[12..16].try_into().unwrap());
                    let byte_len = u64::from_le_bytes(payload[16..24].try_into().unwrap()) as usize;
                    match ShmMapping::map_ro(fd, byte_len, w, h) {
                        Ok(mapping) => {
                            shm_maps.insert(sid, mapping);
                        }
                        Err(err) => {
                            tracing::warn!(%err, sid, "failed to map CEF shm surface");
                        }
                    }
                } else if let Some(fd) = opt_fd {
                    unsafe { close(fd) };
                }
            }
            TAG_FRAME => {
                if let Some(fd) = opt_fd {
                    unsafe { close(fd) };
                }
                if payload.len() < 24 {
                    continue;
                }
                let sid = u64::from_le_bytes(payload[0..8].try_into().unwrap());
                let w = u32::from_le_bytes(payload[8..12].try_into().unwrap());
                let h = u32::from_le_bytes(payload[12..16].try_into().unwrap());
                let slot = payload[16] as usize;
                let dirty_count = u32::from_le_bytes(payload[20..24].try_into().unwrap()) as usize;
                if slot > 1 || payload.len() < 24 + dirty_count * 16 {
                    continue;
                }
                dirty_buf.clear();
                for i in 0..dirty_count {
                    let base = 24 + i * 16;
                    let x = u32::from_le_bytes(payload[base..base + 4].try_into().unwrap());
                    let y = u32::from_le_bytes(payload[base + 4..base + 8].try_into().unwrap());
                    let rw = u32::from_le_bytes(payload[base + 8..base + 12].try_into().unwrap());
                    let rh = u32::from_le_bytes(payload[base + 12..base + 16].try_into().unwrap());
                    dirty_buf.push(DirtyRect {
                        x,
                        y,
                        width: rw,
                        height: rh,
                    });
                }
                if let Some(shm) = shm_maps.get(&sid)
                    && shm.width == w
                    && shm.height == h
                {
                    native_surface::update_surface_bgra(sid, w, h, shm.slot_ref(slot), &dirty_buf);
                    let owner = surface_owners()
                        .lock()
                        .unwrap()
                        .get(&sid)
                        .map(|o| (o.session.clone(), o.dock));
                    if let Some((session_key, dock)) = owner
                        && let Some(session) = find(&session_key)
                    {
                        if dock {
                            let _ = session.dock.frames.0.force_send(FrameUpdate::Redraw);
                        } else {
                            let _ = session.frames.0.force_send(FrameUpdate::Redraw);
                        }
                    }
                }
            }
            TAG_JSON => {
                if let Some(fd) = opt_fd {
                    unsafe { close(fd) };
                }
                let Ok(msg) = serde_json::from_slice::<Value>(&payload) else {
                    continue;
                };
                handle_helper_json(&client, msg, &mut shm_maps);
            }
            _ => {
                if let Some(fd) = opt_fd {
                    unsafe { close(fd) };
                }
            }
        }
    }

    client.alive.store(false, Relaxed);
    let err = client.disconnect_error();
    let pending = std::mem::take(&mut *client.pending.lock().unwrap());
    for (_, tx) in pending {
        let _ = tx.try_send(Err(err.clone()));
    }
    for sid in shm_maps.keys().copied() {
        native_surface::remove_surface(sid);
    }
}

fn handle_helper_json(
    client: &ClientInner,
    msg: Value,
    shm_maps: &mut HashMap<u64, ShmMapping>,
) {
    match msg["op"].as_str() {
        Some("fatal") => {
            if let Some(err) = msg["error"].as_str() {
                *client.fatal_error.lock().unwrap() = Some(err.to_owned());
            }
        }
        Some("reply") => {
            if let Some(id) = msg["id"].as_u64()
                && let Some(tx) = client.pending.lock().unwrap().remove(&id)
            {
                let res = if let Some(err) = msg["err"].as_str() {
                    Err(err.to_owned())
                } else {
                    Ok(msg["ok"].clone())
                };
                let _ = tx.try_send(res);
            }
        }
        Some("state") => {
            if let Some(key) = msg["session"].as_str()
                && let Some(session) = find(key)
            {
                session.event("state", msg["state"].clone());
            }
        }
        Some("event") => {
            if let Some(key) = msg["session"].as_str()
                && let Some(name) = msg["event"].as_str()
                && let Some(session) = find(key)
            {
                let mut data = msg["data"].clone();
                if name == "selection"
                    && data["kind"].as_str() == Some("pick")
                    && data.get("screenshot").is_none()
                {
                    let r = &data["element"]["rect"];
                    let clip = r["x"]
                        .as_f64()
                        .zip(r["y"].as_f64())
                        .zip(r["width"].as_f64())
                        .zip(r["height"].as_f64())
                        .map(|(((x, y), w), h)| (x, y, w, h));
                    if let Some(shot) = save_bgra_evidence(&session, clip) {
                        data["screenshot"] = shot;
                    }
                }
                session.event(name, data);
            }
        }
        Some("download") => {
            let key = msg["key"].as_str().unwrap_or_default();
            let total = msg["total"].as_u64();
            match msg["phase"].as_str() {
                Some("start") => {
                    let session = msg["session"].as_str().and_then(find);
                    let path = PathBuf::from(msg["path"].as_str().unwrap_or_default());
                    let url = msg["url"].as_str().unwrap_or_default();
                    super::downloads::begin(session.as_deref(), key.to_owned(), path, url, total);
                }
                Some("progress") => {
                    super::downloads::progress(key, msg["received"].as_u64().unwrap_or(0), total);
                }
                Some("done") => super::downloads::finish(key, Ok(())),
                Some("failed") => {
                    let error = msg["error"].as_str().unwrap_or("Download failed").to_owned();
                    super::downloads::finish(key, Err(error));
                }
                _ => {}
            }
        }
        Some("cursor") => {
            if let Some(key) = msg["session"].as_str()
                && let Some(code) = msg["code"].as_u64()
                && let Some(session) = find(key)
            {
                session.native_cursor.store(code as u8, Relaxed);
            }
        }
        Some("surface_clear") => {
            if let Some(sid) = msg["surface_id"].as_u64() {
                shm_maps.remove(&sid);
                native_surface::remove_surface(sid);
            }
        }
        Some("dock_state") => {
            if let Some(key) = msg["session"].as_str()
                && let Some(open) = msg["open"].as_bool()
                && let Some(session) = find(key)
            {
                session.dock.open.store(open, Relaxed);
                let _ = session.dock.frames.0.force_send(if open {
                    FrameUpdate::Redraw
                } else {
                    FrameUpdate::Clear
                });
            }
        }
        _ => {}
    }
}

pub(crate) fn sync_surface_layout(
    session_key: &str,
    dock: bool,
    viewport: Viewport,
    scale: f32,
) {
    let w = viewport.width.max(1);
    let h = viewport.height.max(1);
    let s = scale.clamp(0.5, 4.0);
    let key = (session_key.to_owned(), dock);
    let sig = (w, h, s.to_bits());
    {
        let mut layouts = last_layouts().lock().unwrap();
        if layouts.get(&key).copied() == Some(sig) {
            return;
        }
        layouts.insert(key, sig);
    }
    let sid = get_or_assign_surface_id(session_key, dock);
    if let Ok(Some(client)) = ensure_client(false) {
        let _ = client.send_json(&json!({
            "op": "layout",
            "session": session_key,
            "dock": dock,
            "surfaceId": sid,
            "width": w,
            "height": h,
            "scale": s,
        }));
    }
}

pub(super) fn set_focus(session: &Arc<Session>, dock: bool, focused: bool) {
    if is_enabled() && session.shown.load(Relaxed) {
        fire_request(session.clone(), "focus", json!({"dock": dock, "focused": focused}));
    }
}

pub(crate) fn set_visibility(session_key: &str, visible: bool) {
    if let Ok(Some(client)) = ensure_client(false) {
        let _ = client.send_json(&json!({
            "op": "vis",
            "session": session_key,
            "visible": visible,
        }));
    }
}

pub(crate) fn close_session(session_key: &str) {
    last_layouts()
        .lock()
        .unwrap()
        .retain(|(k, _), _| k != session_key);
    for dock in [false, true] {
        if let Some(sid) = surface_ids()
            .lock()
            .unwrap()
            .remove(&(session_key.to_owned(), dock))
        {
            surface_owners().lock().unwrap().remove(&sid);
            native_surface::remove_surface(sid);
        }
    }
    if let Ok(Some(client)) = ensure_client(false) {
        let _ = client.send_json(&json!({
            "op": "close",
            "session": session_key,
        }));
    }
}

pub(crate) fn shutdown() {
    shutdown_inner(None);
}

pub(crate) fn shutdown_sync(timeout: Duration) {
    shutdown_inner(Some(timeout));
}

fn shutdown_inner(sync_timeout: Option<Duration>) {
    let Some(client) = CLIENT.lock().unwrap().take() else {
        return;
    };
    let _ = client.send_json(&json!({"op": "shutdown"}));
    client.alive.store(false, Relaxed);
    let finish = move |timeout: Duration| {
        let deadline = std::time::Instant::now() + timeout;
        let mut child = client.child.lock().unwrap();
        while std::time::Instant::now() < deadline {
            if child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = child.kill();
        let _ = child.wait();
    };
    if let Some(timeout) = sync_timeout {
        finish(timeout);
    } else {
        std::thread::spawn(move || finish(Duration::from_secs(3)));
    }
}

fn save_bgra_evidence(
    session: &Session,
    clip: Option<(f64, f64, f64, f64)>,
) -> Option<Value> {
    let sid = lookup_surface_id(&session.key, false)?;
    let (img_w, img_h, bgra) = native_surface::snapshot_surface_bgra(sid)?;
    let vp = session
        .viewport
        .lock()
        .unwrap()
        .unwrap_or(Viewport {
            width: img_w.max(1),
            height: img_h.max(1),
            scale: 1.0,
        });
    let (png, width, height) = crop_bgra_to_css_rect(&bgra, img_w, img_h, vp, clip, true).ok()?;
    let dir = crate::mods::app_dir().join("browser").join("evidence");
    std::fs::create_dir_all(&dir).ok()?;
    let path = dir.join(next_evidence_filename());
    std::fs::write(&path, &png).ok()?;
    Some(json!({
        "path": path.to_string_lossy(),
        "mimeType": "image/png",
        "width": width,
        "height": height,
    }))
}

pub(crate) fn fire_request(session: Arc<Session>, method: &str, params: Value) {
    let Ok(Some(client)) = ensure_client(false) else {
        return;
    };
    let _ = client.send_json(&json!({
        "op": "fire",
        "session": session.key,
        "method": method,
        "params": params,
    }));
}

pub(crate) async fn request(
    session: Arc<Session>,
    method: &str,
    mut params: Value,
) -> Result<Value, String> {
    if method == "annotations" {
        // Forward to helper so geometry refreshes track pinned selectors.
        if let Ok(Some(client)) = ensure_client(false) {
            let _ = client.send_json(&json!({
                "op": "fire",
                "session": session.key,
                "method": "annotations",
                "params": params,
            }));
        }
        return Ok(json!({"ok": true}));
    }

    if method == "emulation" {
        *session.emulation.lock().unwrap() = params.clone();
        *session.emulation_state.lock().unwrap() = EmulationState::from_value(&params);
    }

    let sid = get_or_assign_surface_id(&session.key, false);
    let dock_sid = get_or_assign_surface_id(&session.key, true);
    let vp = *session.viewport.lock().unwrap();
    let dock_vp = *session.dock.viewport.lock().unwrap();

    if !params.is_object() {
        params = json!({});
    }
    if let Some(obj) = params.as_object_mut() {
        obj.insert("_surfaceId".into(), json!(sid));
        obj.insert("_dockSurfaceId".into(), json!(dock_sid));
        if let Some(vp) = vp {
            obj.entry("_width").or_insert_with(|| json!(vp.width));
            obj.entry("_height").or_insert_with(|| json!(vp.height));
            obj.entry("_scale").or_insert_with(|| json!(vp.scale));
        }
        if let Some(dvp) = dock_vp {
            obj.entry("_dockWidth").or_insert_with(|| json!(dvp.width));
            obj.entry("_dockHeight").or_insert_with(|| json!(dvp.height));
            obj.entry("_dockScale").or_insert_with(|| json!(dvp.scale));
        }
        obj.insert("_visible".into(), json!(session.shown.load(Relaxed)));
    }

    let client = ensure_client(true)?.ok_or_else(|| "CEF helper unavailable".to_string())?;
    let id = NEXT_REQ_ID.fetch_add(1, Relaxed);
    let (tx, rx) = async_channel::bounded(1);
    client.pending.lock().unwrap().insert(id, tx);
    if let Err(err) = client.send_json(&json!({
        "op": "req",
        "id": id,
        "session": session.key,
        "method": method,
        "params": params,
    })) {
        client.pending.lock().unwrap().remove(&id);
        return Err(err);
    }
    let mut reply = rx
        .recv()
        .await
        .map_err(|_| "CEF browser helper disconnected".to_string())??;

    // Zero-flash GPU framebuffer evidence capture for `pick` & `screenshot`!
    if matches!(method, "pick" | "screenshot") && reply.get("screenshot").is_none() {
        let clip = if method == "pick" {
            let r = &reply["element"]["rect"];
            r["x"]
                .as_f64()
                .zip(r["y"].as_f64())
                .zip(r["width"].as_f64())
                .zip(r["height"].as_f64())
                .map(|(((x, y), w), h)| (x, y, w, h))
        } else if let Some(r) = reply.get("clip").and_then(Value::as_object) {
            r.get("x")
                .and_then(Value::as_f64)
                .zip(r.get("y").and_then(Value::as_f64))
                .zip(r.get("width").and_then(Value::as_f64))
                .zip(r.get("height").and_then(Value::as_f64))
                .map(|(((x, y), w), h)| (x, y, w, h))
        } else {
            None
        };
        if let Some(shot) = save_bgra_evidence(&session, clip) {
            if method == "pick" {
                reply["screenshot"] = shot;
            } else {
                reply = shot;
            }
        }
    }

    if method == "devtoolsOpen" {
        session.dock.open.store(true, Relaxed);
    } else if method == "devtoolsClose" {
        session.dock.open.store(false, Relaxed);
    }
    Ok(reply)
}

// ============================================================================
// Helper Process Entry Point (`kavex --type=*` and `kavex --cef-helper`)
// ============================================================================

pub(crate) fn maybe_run_cef_helper(args: &[String]) -> Option<i32> {
    if args.iter().any(|a| a.starts_with("--type=")) {
        return Some(run_cef_subprocess(args));
    }
    if args.get(1).map(String::as_str) == Some("--cef-helper") {
        return Some(run_cef_browser_host(args));
    }
    None
}

struct OwnedArgv {
    _cstrings: Vec<CString>,
    ptrs: Vec<*mut c_char>,
}

impl OwnedArgv {
    fn from_args(args: &[String]) -> Self {
        let cstrings: Vec<CString> = args
            .iter()
            .map(|a| CString::new(a.as_str()).unwrap_or_else(|_| CString::new("").unwrap()))
            .collect();
        let mut ptrs: Vec<*mut c_char> = cstrings.iter().map(|s| s.as_ptr() as *mut c_char).collect();
        ptrs.push(ptr::null_mut());
        Self {
            _cstrings: cstrings,
            ptrs,
        }
    }

    fn as_main_args(&mut self) -> CefMainArgs {
        CefMainArgs {
            argc: (self.ptrs.len() - 1) as c_int,
            _pad: 0,
            argv: self.ptrs.as_mut_ptr(),
        }
    }
}

fn run_cef_subprocess(args: &[String]) -> i32 {
    let cef_dir = std::env::var("KAVEX_CEF_DIR")
        .map(PathBuf::from)
        .ok()
        .or_else(|| find_cef_dir().cloned());
    let Some(cef_dir) = cef_dir else {
        return 1;
    };
    let Ok(lib) = CefLib::load(&cef_dir) else {
        return 1;
    };
    let mut owned = OwnedArgv::from_args(args);
    let main_args = owned.as_main_args();
    let app = create_cef_app(&lib);
    let code = unsafe { (lib.execute_process)(&main_args, app as *mut c_void, ptr::null_mut()) };
    if code >= 0 { code } else { 0 }
}

// ---------- CEF App (`on_before_command_line_processing`) ----------

struct AppState {
    lib: *const CefLib,
}

unsafe extern "C" fn app_on_before_command_line_processing(
    self_ptr: *mut c_void,
    _process_type: *const CefString,
    cmd: *mut c_void,
) {
    if cmd.is_null() {
        return;
    }
    let obj = self_ptr as *mut CefObj<SIZE_APP, AppState>;
    let lib = unsafe { &*(*obj).state.lib };
    let add = |flag: &str| {
        let mut s = lib.to_cef_string(flag);
        unsafe { cmdline_append_switch(cmd, &s) };
        lib.clear_cef_string(&mut s);
    };
    let add_kv = |flag: &str, val: &str| {
        let mut k = lib.to_cef_string(flag);
        let mut v = lib.to_cef_string(val);
        unsafe { cmdline_append_switch_with_value(cmd, &k, &v) };
        lib.clear_cef_string(&mut k);
        lib.clear_cef_string(&mut v);
    };
    add("disable-gpu-vsync");
    add("disable-background-timer-throttling");
    add("disable-renderer-backgrounding");
    add("disable-backgrounding-occluded-windows");
    add("disable-dev-shm-usage");
    add("no-first-run");
    add("no-default-browser-check");
    add_kv("disable-features", "CalculateNativeWinOcclusion");
    // Respect headless / Wayland / X11 environments seamlessly.
    let has_display = std::env::var("DISPLAY").is_ok_and(|v| !v.is_empty());
    let has_wayland = std::env::var("WAYLAND_DISPLAY").is_ok_and(|v| !v.is_empty());
    if !has_display && has_wayland {
        add_kv("ozone-platform", "wayland");
    } else if !has_display && !has_wayland {
        add("headless");
        add_kv("ozone-platform", "headless");
    }
    // CEF C API transfers a ref on `cmd`.
    unsafe { cef_release(cmd) };
}

fn create_cef_app(lib: &CefLib) -> *mut CefObj<SIZE_APP, AppState> {
    let app = CefObj::<SIZE_APP, AppState>::alloc(AppState { lib: lib as *const _ });
    unsafe {
        (*app).set_fn(
            OFF_APP_ON_BEFORE_CMDLINE,
            app_on_before_command_line_processing
                as unsafe extern "C" fn(*mut c_void, *const CefString, *mut c_void),
        );
    }
    app
}

// ---------- CEF Task Posting Helper ----------

struct ClosureTask {
    func: Option<Box<dyn FnOnce() + Send>>,
}

unsafe extern "C" fn task_execute(self_ptr: *mut c_void) {
    let obj = self_ptr as *mut CefObj<SIZE_TASK, ClosureTask>;
    if let Some(f) = unsafe { (*obj).state.func.take() } {
        f();
    }
}

fn post_ui_task(lib: &CefLib, f: impl FnOnce() + Send + 'static) {
    let task = CefObj::<SIZE_TASK, ClosureTask>::alloc(ClosureTask {
        func: Some(Box::new(f)),
    });
    unsafe {
        (*task).set_fn(OFF_TASK_EXECUTE, task_execute as unsafe extern "C" fn(*mut c_void));
        (lib.post_task)(TID_UI, task as *mut c_void);
    }
}

// ---------- CEF Helper Host State (lives strictly on TID_UI) ----------

struct HostWrite {
    fd: c_int,
    lock: Mutex<()>,
}

impl HostWrite {
    fn send_json(&self, v: &Value) {
        if let Ok(bytes) = serde_json::to_vec(v) {
            let _g = self.lock.lock().unwrap();
            let _ = send_frame(self.fd, TAG_JSON, &bytes, None);
        }
    }

    fn send_shm(&self, surface_id: u64, width: u32, height: u32, byte_len: u64, fd: c_int) {
        let mut payload = [0u8; 24];
        payload[0..8].copy_from_slice(&surface_id.to_le_bytes());
        payload[8..12].copy_from_slice(&width.to_le_bytes());
        payload[12..16].copy_from_slice(&height.to_le_bytes());
        payload[16..24].copy_from_slice(&byte_len.to_le_bytes());
        let _g = self.lock.lock().unwrap();
        let _ = send_frame(self.fd, TAG_SHM_FD, &payload, Some(fd));
    }

    fn send_frame_notify(
        &self,
        surface_id: u64,
        width: u32,
        height: u32,
        slot: u8,
        dirty: &[CefRect],
    ) {
        let mut payload = Vec::with_capacity(24 + dirty.len() * 16);
        payload.extend_from_slice(&surface_id.to_le_bytes());
        payload.extend_from_slice(&width.to_le_bytes());
        payload.extend_from_slice(&height.to_le_bytes());
        payload.push(slot);
        payload.extend_from_slice(&[0u8; 3]);
        payload.extend_from_slice(&(dirty.len() as u32).to_le_bytes());
        for r in dirty {
            payload.extend_from_slice(&(r.x.max(0) as u32).to_le_bytes());
            payload.extend_from_slice(&(r.y.max(0) as u32).to_le_bytes());
            payload.extend_from_slice(&(r.width.max(0) as u32).to_le_bytes());
            payload.extend_from_slice(&(r.height.max(0) as u32).to_le_bytes());
        }
        let _g = self.lock.lock().unwrap();
        let _ = send_frame(self.fd, TAG_FRAME, &payload, None);
    }
}

type CdpCallback = Box<dyn FnOnce(Result<Value, String>)>;

struct PendingNav {
    req_id: u64,
    started: bool,
}

struct OsrSurfaceState {
    surface_id: u64,
    width: u32,
    height: u32,
    scale: f32,
    geom: Arc<Mutex<(u32, u32, f32)>>,
    shm: Option<ShmMapping>,
    popup: Option<Popup>,
    pending_hover: Option<CefMouseEvent>,
    wheel_remainder: super::native_common::WheelRemainder,
    next_slot: u8,
    browser: *mut c_void,
}

// CEF renders native <select> menus into a separate BGRA image. Keep just that
// image so a page paint under an open menu cannot wipe out the highlight.
#[derive(Default)]
struct Popup {
    origin: (i32, i32),
    width: i32,
    height: i32,
    pixels: Vec<u8>,
}

impl Popup {
    fn blit(&self, dst: &mut [u8], w: u32, h: u32, scale: f32) -> Option<CefRect> {
        // OnPopupSize uses view coordinates. Both OnPaint buffers use device pixels.
        let left = (self.origin.0 as f32 * scale).round() as i32;
        let top = (self.origin.1 as f32 * scale).round() as i32;
        let x = left.max(0);
        let y = top.max(0);
        let right = left.saturating_add(self.width).min(w as i32);
        let bottom = top.saturating_add(self.height).min(h as i32);
        if right <= x || bottom <= y {
            return None;
        }
        let bytes = (right - x) as usize * 4;
        for row in y..bottom {
            let src = ((row - top) as usize * self.width as usize + (x - left) as usize) * 4;
            let out = (row as usize * w as usize + x as usize) * 4;
            dst[out..out + bytes].copy_from_slice(&self.pixels[src..src + bytes]);
        }
        Some(CefRect { x, y, width: right - x, height: bottom - y })
    }
}

struct CefTab {
    session: String,
    main: OsrSurfaceState,
    dock: OsrSurfaceState,
    dock_open: bool,
    visible: bool,
    inspecting: bool,
    passing: bool,
    url: String,
    title: String,
    loading: bool,
    can_go_back: bool,
    can_go_forward: bool,
    error: Option<String>,
    console: VecDeque<Value>,
    network: VecDeque<Value>,
    annotations: AnnotationGeometry,
    region_evidence: HashMap<String, Value>,
    emulation: Value,
    // Hosts with a chosen color scheme, and the one the page has now.
    schemes: Value,
    scheme: &'static str,
    devtools_reg: *mut c_void,
    next_cdp_id: i64,
    cdp_pending: HashMap<i64, CdpCallback>,
    pending_create: Vec<(u64, String, Value)>,
    pending_nav: Option<PendingNav>,
    inspector: InspectorInput,
    // Set while an agent drives the page: main-frame navigation stays on loopback.
    local_only: bool,
    // The open dialog's `cef_jsdialog_callback_t` (one reference held), or null.
    dialog: *mut c_void,
}

impl CefTab {
    fn state_json(&self) -> Value {
        json!({
            "url": self.url,
            "title": self.title,
            "loading": self.loading,
            "canGoBack": self.can_go_back,
            "canGoForward": self.can_go_forward,
            "error": self.error,
            "inspecting": self.inspecting,
            "local": local_address(&self.url),
        })
    }

    fn queue_cdp(
        &mut self,
        method: &str,
        params: Value,
        cb: Option<CdpCallback>,
    ) -> Option<(i64, *mut c_void, Vec<u8>)> {
        if self.main.browser.is_null() {
            if let Some(cb) = cb {
                cb(Err("browser not ready".into()));
            }
            return None;
        }
        let id = self.next_cdp_id;
        self.next_cdp_id += 1;
        if let Some(cb) = cb {
            self.cdp_pending.insert(id, cb);
        }
        let payload = json!({
            "id": id,
            "method": method,
            "params": params,
        });
        let bytes = serde_json::to_vec(&payload).unwrap_or_default();
        unsafe { cef_add_ref(self.main.browser) };
        Some((id, self.main.browser, bytes))
    }

    /// Sets the color scheme chosen for the host of `url`. A chosen scheme is sent for every
    /// load, as a new page process can start without it.
    fn queue_scheme(&mut self, url: &str) -> Option<(i64, *mut c_void, Vec<u8>)> {
        let scheme = scheme_for(&self.schemes, url);
        if scheme == "system" && self.scheme == scheme {
            return None;
        }
        self.scheme = scheme;
        self.queue_cdp("Emulation.setEmulatedMedia", scheme_media(scheme), None)
    }

    // CEF 156's wheel API sends an end event at the old position 500 ms
    // later. It can close a <select> opened in the meantime. CDP completes
    // the page wheel event immediately. Popups and DevTools are separate
    // widgets and still need CEF's own routing.
    fn queue_page_wheel(&mut self, params: &Value) -> Option<(i64, *mut c_void, Vec<u8>)> {
        self.main.pending_hover = None;
        if self.main.popup.is_some() {
            return None;
        }
        // The page should receive CSS pixels even when the preview has a
        // different device density than the host.
        let ratio = if self.emulation["enabled"] == true
            && let Some(dpr) = self.emulation["dpr"].as_f64().filter(|dpr| *dpr > 0.)
        {
            dpr / self.main.scale as f64
        } else {
            1.
        };
        self.queue_cdp("Input.dispatchMouseEvent", json!({
            "type": "mouseWheel",
            "x": params["x"], "y": params["y"],
            "deltaX": params["deltaX"].as_f64().unwrap_or_default() * ratio,
            "deltaY": params["deltaY"].as_f64().unwrap_or_default() * ratio,
            "modifiers": cdp_modifier_mask(params.get("modifiers")),
        }), None)
    }

    fn queue_eval_js(
        &mut self,
        expr: String,
        cb: impl FnOnce(Result<Value, String>) + 'static,
    ) -> Option<(i64, *mut c_void, Vec<u8>)> {
        self.queue_cdp(
            "Runtime.evaluate",
            json!({
                "expression": expr,
                "returnByValue": true,
                "awaitPromise": true,
            }),
            Some(Box::new(move |res| match res {
                Ok(v) => {
                    if let Some(exc) = v.get("exceptionDetails") {
                        let msg = exc["exception"]["description"]
                            .as_str()
                            .or_else(|| exc["text"].as_str())
                            .unwrap_or("JS evaluation error");
                        cb(Err(msg.to_owned()));
                    } else {
                        cb(Ok(v["result"]["value"].clone()));
                    }
                }
                Err(e) => cb(Err(e)),
            })),
        )
    }

    fn queue_read_page(
        &mut self,
        point: Value,
        action: Value,
        direction: Value,
        entries: Value,
        cb: impl FnOnce(Result<Value, String>) + 'static,
    ) -> Option<(i64, *mut c_void, Vec<u8>)> {
        let arg = json!({
            "point": point,
            "action": action,
            "direction": direction,
            "entries": entries,
            "styleFields": STYLE_FIELDS,
            "documentEpoch": 1,
            "namespace": self.session,
            "emulated": self.emulation["enabled"] == true,
        });
        let arg_str = serde_json::to_string(&arg).unwrap_or_else(|_| "{}".into());
        let expr = format!(
            "(() => {{ if (!globalThis.__kavexReadPage) {{ globalThis.__kavexReadPage = ({READ_PAGE_JS}); }} return globalThis.__kavexReadPage({arg_str}); }})()"
        );
        self.queue_eval_js(expr, cb)
    }
}

/// Dispatch a prepared CDP packet outside any `HOST` `RefCell` borrow so
/// synchronous CEF callbacks can never collide with an active borrow.
fn dispatch_cdp(session: &str, packet: Option<(i64, *mut c_void, Vec<u8>)>) -> bool {
    let Some((id, browser, bytes)) = packet else {
        return false;
    };
    let host = unsafe { browser_get_host(browser) };
    let ok = if host.is_null() {
        false
    } else {
        let sent = unsafe { host_send_dev_tools_message(host, &bytes) };
        unsafe { cef_release(host) };
        sent
    };
    unsafe { cef_release(browser) };
    if !ok {
        let cb = with_host(|host| host.tabs.get_mut(session)?.cdp_pending.remove(&id)).flatten();
        if let Some(cb) = cb {
            cb(Err("failed to dispatch DevTools message".into()));
        }
    }
    ok
}

struct HostState {
    lib: &'static CefLib,
    writer: Arc<HostWrite>,
    tabs: HashMap<String, CefTab>,
    shutting_down: bool,
}

thread_local! {
    static HOST: RefCell<Option<HostState>> = const { RefCell::new(None) };
}

fn with_host<R>(f: impl FnOnce(&mut HostState) -> R) -> Option<R> {
    HOST.with(|cell| cell.borrow_mut().as_mut().map(f))
}

fn emit_state(writer: &HostWrite, tab: &CefTab) {
    writer.send_json(&json!({
        "op": "state",
        "session": tab.session,
        "state": tab.state_json(),
    }));
}

fn web_origin(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?;
    (["http", "https"].iter().any(|web| scheme.eq_ignore_ascii_case(web)) && !authority.is_empty())
        .then(|| format!("{scheme}://{authority}").to_ascii_lowercase())
}

fn reply_ok(writer: &HostWrite, id: u64, ok: Value) {
    writer.send_json(&json!({ "op": "reply", "id": id, "ok": ok }));
}

fn reply_err(writer: &HostWrite, id: u64, err: impl Into<String>) {
    writer.send_json(&json!({ "op": "reply", "id": id, "err": err.into() }));
}

// ---------- CEF Client / Handler Callbacks ----------

#[derive(Clone)]
struct HandlerTag {
    session: String,
    dock: bool,
    geom: Arc<Mutex<(u32, u32, f32)>>,
}

struct ClientData {
    render: *mut c_void,
    life_span: *mut c_void,
    load: *mut c_void,
    display: *mut c_void,
    request: *mut c_void,
    jsdialog: *mut c_void,
    download: *mut c_void,
}

impl Drop for ClientData {
    fn drop(&mut self) {
        unsafe {
            cef_release(self.render);
            cef_release(self.life_span);
            cef_release(self.load);
            cef_release(self.display);
            cef_release(self.request);
            cef_release(self.jsdialog);
            cef_release(self.download);
        }
    }
}

unsafe extern "C" fn client_get_jsdialog(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.jsdialog };
    unsafe { cef_add_ref(h) };
    h
}

// Page dialogs wait for Kavex's own UI or an agent (`dialog`), never a native one.
unsafe extern "C" fn jsdialog_on_jsdialog(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    _origin_url: *const CefString,
    dialog_type: c_int,
    message: *const CefString,
    default_prompt_text: *const CefString,
    callback: *mut c_void,
    _suppress_message: *mut c_int,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_JSDIALOG_HANDLER, HandlerTag>)).state };
    let kind = match dialog_type {
        1 => "confirm",
        2 => "prompt",
        _ => "alert",
    };
    hold_dialog(tag, browser, kind, message, (kind == "prompt").then_some(default_prompt_text), callback);
    unsafe { cef_release(browser) };
    1
}

unsafe extern "C" fn jsdialog_on_before_unload(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    message: *const CefString,
    _is_reload: c_int,
    callback: *mut c_void,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_JSDIALOG_HANDLER, HandlerTag>)).state };
    hold_dialog(tag, browser, "beforeunload", message, None, callback);
    unsafe { cef_release(browser) };
    1
}

unsafe extern "C" fn jsdialog_on_reset(self_ptr: *mut c_void, browser: *mut c_void) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_JSDIALOG_HANDLER, HandlerTag>)).state };
    if !tag.dock {
        dismiss_dialog(&tag.session);
    }
    unsafe { cef_release(browser) };
}

/// Keeps the callback's reference until the dialog is answered. A second
/// dialog while one waits, or one from DevTools, is dismissed at once.
fn hold_dialog(
    tag: &HandlerTag,
    browser: *mut c_void,
    kind: &str,
    message: *const CefString,
    default_text: Option<*const CefString>,
    callback: *mut c_void,
) {
    let held = !tag.dock
        && with_host(|host| {
            let message = host.lib.from_cef_string(message);
            let default_text = default_text.map(|text| host.lib.from_cef_string(text));
            // `tab.url` may already name the page it is leaving for.
            let frame = unsafe { browser_get_main_frame(browser) };
            let url = if frame.is_null() {
                String::new()
            } else {
                let url = host.lib.take_userfree_string(unsafe { frame_get_url(frame) });
                unsafe { cef_release(frame) };
                url
            };
            let tab = host.tabs.get_mut(&tag.session).filter(|tab| tab.dialog.is_null())?;
            tab.dialog = callback;
            let url = if url.is_empty() { &tab.url } else { &url };
            let data = json!({ "kind": kind, "message": message, "defaultText": default_text, "url": url });
            host.writer.send_json(&json!({ "op": "event", "session": tag.session, "event": "dialog", "data": data }));
            Some(())
        })
        .flatten()
        .is_some();
    if !held {
        unsafe {
            jsdialog_continue(callback, false, ptr::null());
            cef_release(callback);
        }
    }
}

fn take_dialog(session: &str) -> Option<*mut c_void> {
    with_host(|host| host.tabs.get_mut(session).map(|tab| std::mem::replace(&mut tab.dialog, ptr::null_mut())))
        .flatten()
        .filter(|callback| !callback.is_null())
}

/// Continuing can re-enter CEF's handlers, so it runs outside `with_host`.
fn dismiss_dialog(session: &str) {
    if let Some(callback) = take_dialog(session) {
        unsafe {
            jsdialog_continue(callback, false, ptr::null());
            cef_release(callback);
        }
        with_host(|host| host.writer.send_json(&json!({ "op": "event", "session": session, "event": "dialog", "data": null })));
    }
}

unsafe extern "C" fn client_get_render(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.render };
    unsafe { cef_add_ref(h) };
    h
}

unsafe extern "C" fn client_get_life_span(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.life_span };
    unsafe { cef_add_ref(h) };
    h
}

unsafe extern "C" fn client_get_load(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.load };
    unsafe { cef_add_ref(h) };
    h
}

unsafe extern "C" fn client_get_display(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.display };
    unsafe { cef_add_ref(h) };
    h
}

unsafe extern "C" fn client_get_request(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.request };
    unsafe { cef_add_ref(h) };
    h
}

unsafe extern "C" fn client_get_download(self_ptr: *mut c_void) -> *mut c_void {
    let obj = self_ptr as *mut CefObj<SIZE_CLIENT, ClientData>;
    let h = unsafe { (*obj).state.download };
    unsafe { cef_add_ref(h) };
    h
}

unsafe extern "C" fn render_get_view_rect(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    rect: *mut CefRect,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_RENDER_HANDLER, HandlerTag>)).state };
    let (w, h, _) = *tag.geom.lock().unwrap();
    if !rect.is_null() {
        unsafe {
            *rect = CefRect {
                x: 0,
                y: 0,
                width: w.max(1) as c_int,
                height: h.max(1) as c_int,
            };
        }
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn render_get_screen_info(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    info: *mut CefScreenInfo,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_RENDER_HANDLER, HandlerTag>)).state };
    let (w, h, scale) = *tag.geom.lock().unwrap();
    if !info.is_null() {
        let r = CefRect {
            x: 0,
            y: 0,
            width: w.max(1) as c_int,
            height: h.max(1) as c_int,
        };
        unsafe {
            (*info).device_scale_factor = scale.clamp(0.5, 4.0);
            (*info).depth = 32;
            (*info).depth_per_component = 8;
            (*info).is_monochrome = 0;
            (*info).rect = r;
            (*info).available_rect = r;
        }
    }
    unsafe { cef_release(browser) };
    1
}

fn set_popup(tag: &HandlerTag, browser: *mut c_void, popup: Option<Popup>) {
    let repaint = with_host(|host| {
        let Some(tab) = host.tabs.get_mut(&tag.session) else { return false };
        let surf = if tag.dock { &mut tab.dock } else { &mut tab.main };
        if popup.is_none() {
            surf.pending_hover = None;
        }
        std::mem::replace(&mut surf.popup, popup).is_some()
    });
    // Ask CEF to restore the page underneath a closed or repositioned popup.
    if repaint == Some(true) {
        unsafe {
            let host = browser_get_host(browser);
            if !host.is_null() {
                host_invalidate(host, PET_VIEW);
                cef_release(host);
            }
        }
    }
}

unsafe extern "C" fn render_on_popup_show(self_ptr: *mut c_void, browser: *mut c_void, show: c_int) {
    if show == 0 {
        let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_RENDER_HANDLER, HandlerTag>)).state };
        set_popup(tag, browser, None);
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn render_on_popup_size(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    rect: *const CefRect,
) {
    if let Some(rect) = unsafe { rect.as_ref() } {
        let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_RENDER_HANDLER, HandlerTag>)).state };
        set_popup(tag, browser, Some(Popup { origin: (rect.x, rect.y), ..Default::default() }));
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn render_on_paint(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    element_type: c_int,
    dirty_count: usize,
    dirty_rects: *const CefRect,
    buffer: *const c_void,
    width: c_int,
    height: c_int,
) {
    if matches!(element_type, PET_VIEW | PET_POPUP) && !buffer.is_null() && width > 0 && height > 0 {
        let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_RENDER_HANDLER, HandlerTag>)).state };
        let w = width as u32;
        let h = height as u32;
        let byte_len = (w as usize) * (h as usize) * 4;
        let src = unsafe { std::slice::from_raw_parts(buffer as *const u8, byte_len) };
        let dirty_slice = if !dirty_rects.is_null() && dirty_count > 0 {
            unsafe { std::slice::from_raw_parts(dirty_rects, dirty_count) }
        } else {
            &[]
        };
        let mut pending_move = None;
        with_host(|host| {
            let Some(tab) = host.tabs.get_mut(&tag.session) else {
                return;
            };
            let surf = if tag.dock { &mut tab.dock } else { &mut tab.main };
            if element_type == PET_POPUP {
                let Some(popup) = &mut surf.popup else { return };
                let hover = surf.pending_hover.take();
                popup.width = width;
                popup.height = height;
                popup.pixels.clear();
                popup.pixels.extend_from_slice(src);
                let Some(shm) = &mut surf.shm else { return };
                let (w, h) = (shm.width, shm.height);
                let slot = surf.next_slot;
                if let Some(rect) = popup.blit(shm.slot_mut(slot as usize), w, h, surf.scale) {
                    pending_move = hover.filter(|ev| {
                        let x = (ev.x as f32 * surf.scale).floor() as i32;
                        let y = (ev.y as f32 * surf.scale).floor() as i32;
                        (rect.x..rect.x + rect.width).contains(&x)
                            && (rect.y..rect.y + rect.height).contains(&y)
                    });
                    surf.next_slot = 1 - slot;
                    host.writer.send_frame_notify(surf.surface_id, w, h, slot, &[rect]);
                }
                return;
            }
            let resized = surf
                .shm
                .as_ref()
                .is_none_or(|m| m.width != w || m.height != h);
            if resized {
                let name = format!("kavex-cef-{}", surf.surface_id);
                match ShmMapping::create_rw(&name, w, h) {
                    Ok(shm) => {
                        host.writer
                            .send_shm(surf.surface_id, w, h, shm.len as u64, shm.fd);
                        surf.shm = Some(shm);
                        surf.next_slot = 0;
                    }
                    Err(err) => {
                        tracing::warn!(%err, "failed to allocate CEF shm buffer");
                        return;
                    }
                }
            }
            let Some(shm) = surf.shm.as_mut() else {
                return;
            };
            let slot = if resized { 0 } else { surf.next_slot };
            surf.next_slot = 1 - slot;
            let dst = shm.slot_mut(slot as usize);
            let full_copy = resized
                || dirty_slice.is_empty()
                || dirty_slice.iter().any(|r| {
                    r.x <= 0 && r.y <= 0 && r.width as u32 >= w && r.height as u32 >= h
                });
            let full = [CefRect { x: 0, y: 0, width, height }];
            let dirty = if full_copy {
                dst.copy_from_slice(src);
                &full[..]
            } else {
                let stride = (w as usize) * 4;
                for r in dirty_slice {
                    let x0 = (r.x.max(0) as u32).min(w);
                    let y0 = (r.y.max(0) as u32).min(h);
                    let x1 = (r.x.saturating_add(r.width).max(0) as u32).min(w);
                    let y1 = (r.y.saturating_add(r.height).max(0) as u32).min(h);
                    if x1 <= x0 || y1 <= y0 {
                        continue;
                    }
                    let row_bytes = ((x1 - x0) as usize) * 4;
                    for y in y0..y1 {
                        let off = (y as usize) * stride + (x0 as usize) * 4;
                        dst[off..off + row_bytes].copy_from_slice(&src[off..off + row_bytes]);
                    }
                }
                dirty_slice
            };
            if let Some(popup) = &surf.popup {
                popup.blit(dst, w, h, surf.scale);
            }
            host.writer.send_frame_notify(surf.surface_id, w, h, slot, dirty);
        });
        // A quick move can reach the page before Chromium creates the menu.
        // Give the new popup that hover once, outside the host state borrow.
        if let Some(ev) = pending_move {
            unsafe {
                let host = browser_get_host(browser);
                if !host.is_null() {
                    host_send_mouse_move_event(host, &ev, false);
                    cef_release(host);
                }
            }
        }
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn life_span_on_before_popup(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    frame: *mut c_void,
    _popup_id: c_int,
    target_url: *const CefString,
    _target_frame_name: *const CefString,
    _disposition: c_int,
    _user_gesture: c_int,
    _features: *const c_void,
    _window_info: *mut c_void,
    _client: *mut *mut c_void,
    _settings: *mut c_void,
    _extra: *mut *mut c_void,
    _no_js: *mut c_int,
) -> c_int {
    // Redirect target="_blank" popups into the same tab (matches WebView2/WKWebView).
    // While an agent drives the page, new windows stay closed.
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LIFE_SPAN_HANDLER, HandlerTag>)).state };
    let locked = with_host(|host| host.tabs.get(&tag.session).is_some_and(|tab| tab.local_only)).unwrap_or(false);
    if !locked && !target_url.is_null() && !browser.is_null() {
        let main = unsafe { browser_get_main_frame(browser) };
        if !main.is_null() {
            unsafe {
                frame_load_url(main, target_url);
                cef_release(main);
            }
        }
    }
    unsafe {
        cef_release(frame);
        cef_release(browser);
    }
    1 // Cancel popup window creation
}

unsafe extern "C" fn life_span_on_after_created(self_ptr: *mut c_void, browser: *mut c_void) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LIFE_SPAN_HANDLER, HandlerTag>)).state };
    let session = tag.session.clone();
    let dock = tag.dock;
    // Register browser ref in HOST, then perform all CEF calls AFTER dropping the borrow!
    let action = with_host(|host| {
        let Some(tab) = host.tabs.get_mut(&session) else {
            unsafe { cef_release(browser) };
            return None;
        };
        if dock {
            if !tab.dock.browser.is_null() {
                unsafe { cef_release(tab.dock.browser) };
            }
            tab.dock.browser = browser;
            tab.dock_open = true;
            host.writer.send_json(&json!({
                "op": "dock_state",
                "session": session,
                "open": true,
            }));
            unsafe { cef_add_ref(browser) };
            return Some((browser, true, true, Vec::new(), Vec::new()));
        }
        if !tab.main.browser.is_null() {
            unsafe { cef_release(tab.main.browser) };
        }
        tab.main.browser = browser;
        let visible = tab.visible;
        let mut init_cdp = Vec::new();
        for m in ["Runtime.enable", "Log.enable", "Network.enable", "Page.enable"] {
            if let Some(pkt) = tab.queue_cdp(m, json!({}), None) {
                init_cdp.push(pkt);
            }
        }
        if let Some(pkt) = tab.queue_cdp("Runtime.addBinding", json!({"name":"__kavexScroll"}), None) {
            init_cdp.push(pkt);
        }
        let queued = std::mem::take(&mut tab.pending_create);
        unsafe { cef_add_ref(browser) };
        Some((browser, false, visible, init_cdp, queued))
    })
    .flatten();

    let Some((b_ref, is_dock, visible, init_cdp, queued)) = action else {
        return;
    };
    let h = unsafe { browser_get_host(b_ref) };
    if !h.is_null() {
        if !is_dock {
            let obs = create_devtools_observer(session.clone());
            let reg = unsafe { host_add_dev_tools_observer(h, obs as *mut c_void) };
            with_host(|host| {
                if let Some(tab) = host.tabs.get_mut(&session) {
                    tab.devtools_reg = reg;
                } else {
                    unsafe { cef_release(reg) };
                }
            });
            unsafe {
                host_was_resized(h);
                host_was_hidden(h, !visible);
            }
        } else {
            unsafe { host_was_resized(h) };
        }
        unsafe { cef_release(h) };
    }
    unsafe { cef_release(b_ref) };

    for pkt in init_cdp {
        dispatch_cdp(&session, Some(pkt));
    }
    for (req_id, method, params) in queued {
        handle_host_request(req_id, &session, &method, params);
    }
}

unsafe extern "C" fn life_span_on_before_close(self_ptr: *mut c_void, browser: *mut c_void) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LIFE_SPAN_HANDLER, HandlerTag>)).state };
    let session = tag.session.clone();
    let dock = tag.dock;
    if !dock {
        dismiss_dialog(&session);
    }
    let (should_quit, lib, pending_cbs) = with_host(|host| {
        let mut cbs = Vec::new();
        if let Some(tab) = host.tabs.get_mut(&session) {
            if dock {
                if !tab.dock.browser.is_null() {
                    unsafe { cef_release(tab.dock.browser) };
                    tab.dock.browser = ptr::null_mut();
                }
                tab.dock_open = false;
                tab.dock.shm = None;
                host.writer.send_json(&json!({
                    "op": "surface_clear",
                    "surface_id": tab.dock.surface_id,
                }));
                host.writer.send_json(&json!({
                    "op": "dock_state",
                    "session": session,
                    "open": false,
                }));
            } else {
                if !tab.devtools_reg.is_null() {
                    unsafe { cef_release(tab.devtools_reg) };
                    tab.devtools_reg = ptr::null_mut();
                }
                if !tab.main.browser.is_null() {
                    unsafe { cef_release(tab.main.browser) };
                    tab.main.browser = ptr::null_mut();
                }
                tab.main.shm = None;
                cbs.extend(std::mem::take(&mut tab.cdp_pending).into_values());
                if let Some(nav) = tab.pending_nav.take() {
                    reply_err(&host.writer, nav.req_id, "browser closed");
                }
            }
        }
        let quit = host.shutting_down
            && host
                .tabs
                .values()
                .all(|t| t.main.browser.is_null() && t.dock.browser.is_null());
        (quit, Some(host.lib), cbs)
    })
    .unwrap_or((false, None, Vec::new()));
    for cb in pending_cbs {
        cb(Err("browser closed".into()));
    }
    if should_quit && let Some(lib) = lib {
        unsafe { (lib.quit_message_loop)() };
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn load_on_loading_state_change(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    is_loading: c_int,
    can_go_back: c_int,
    can_go_forward: c_int,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LOAD_HANDLER, HandlerTag>)).state };
    if !tag.dock {
        let mut scheme = None;
        with_host(|host| {
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                tab.loading = is_loading != 0;
                tab.can_go_back = can_go_back != 0;
                tab.can_go_forward = can_go_forward != 0;
                emit_state(&host.writer, tab);
                if !tab.loading
                    && tab.pending_nav.as_ref().is_some_and(|n| n.started)
                    && let Some(nav) = tab.pending_nav.take()
                {
                    reply_ok(&host.writer, nav.req_id, tab.state_json());
                }
                // A cancelled load or a download leaves the old page its own scheme.
                if !tab.loading {
                    let url = tab.url.clone();
                    scheme = tab.queue_scheme(&url);
                }
            }
        });
        dispatch_cdp(&tag.session, scheme);
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn load_on_load_start(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    frame: *mut c_void,
    _transition: c_int,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LOAD_HANDLER, HandlerTag>)).state };
    if !tag.dock && !frame.is_null() && unsafe { frame_is_main(frame) } {
        with_host(|host| {
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                tab.inspector.reset();
                tab.annotations.clear();
                tab.main.popup = None;
                tab.main.pending_hover = None;
                tab.region_evidence.clear();
                tab.loading = true;
                tab.error = None;
                if let Some(nav) = tab.pending_nav.as_mut() {
                    nav.started = true;
                }
                emit_state(&host.writer, tab);
            }
        });
    }
    unsafe {
        cef_release(frame);
        cef_release(browser);
    }
}

unsafe extern "C" fn load_on_load_end(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    frame: *mut c_void,
    _status: c_int,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LOAD_HANDLER, HandlerTag>)).state };
    if !tag.dock && !frame.is_null() && unsafe { frame_is_main(frame) } {
        with_host(|host| {
            let url = host.lib.take_userfree_string(unsafe { frame_get_url(frame) });
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                if !url.is_empty() && url != "about:blank" {
                    tab.url = url.clone();
                }
                tab.loading = false;
                emit_state(&host.writer, tab);
                if url != "about:blank"
                    && let Some(nav) = tab.pending_nav.take()
                {
                    reply_ok(&host.writer, nav.req_id, tab.state_json());
                }
            }
        });
    }
    unsafe {
        cef_release(frame);
        cef_release(browser);
    }
}

unsafe extern "C" fn load_on_load_error(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    frame: *mut c_void,
    error_code: c_int,
    error_text: *const CefString,
    failed_url: *const CefString,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_LOAD_HANDLER, HandlerTag>)).state };
    // Ignore ERR_ABORTED (-3) caused by superseded navigations or stop().
    if !tag.dock && error_code != -3 && !frame.is_null() && unsafe { frame_is_main(frame) } {
        with_host(|host| {
            let err_s = host.lib.from_cef_string(error_text);
            let url_s = host.lib.from_cef_string(failed_url);
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                tab.loading = false;
                if !url_s.is_empty() {
                    tab.url = url_s;
                }
                tab.error = Some(if err_s.is_empty() {
                    format!("Navigation error ({error_code})")
                } else {
                    err_s
                });
                emit_state(&host.writer, tab);
                if let Some(nav) = tab.pending_nav.take() {
                    reply_ok(&host.writer, nav.req_id, tab.state_json());
                }
            }
        });
    }
    unsafe {
        cef_release(frame);
        cef_release(browser);
    }
}

unsafe extern "C" fn display_on_address_change(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    frame: *mut c_void,
    url: *const CefString,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_DISPLAY_HANDLER, HandlerTag>)).state };
    if !tag.dock && !frame.is_null() && unsafe { frame_is_main(frame) } {
        with_host(|host| {
            let url_s = host.lib.from_cef_string(url);
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                tab.url = url_s;
                emit_state(&host.writer, tab);
            }
        });
    }
    unsafe {
        cef_release(frame);
        cef_release(browser);
    }
}

unsafe extern "C" fn display_on_title_change(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    title: *const CefString,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_DISPLAY_HANDLER, HandlerTag>)).state };
    if !tag.dock {
        with_host(|host| {
            let title_s = host.lib.from_cef_string(title);
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                tab.title = title_s;
                emit_state(&host.writer, tab);
            }
        });
    }
    unsafe { cef_release(browser) };
}

unsafe extern "C" fn display_on_console_message(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    level: c_int,
    message: *const CefString,
    source: *const CefString,
    line: c_int,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_DISPLAY_HANDLER, HandlerTag>)).state };
    if !tag.dock {
        with_host(|host| {
            let msg = host.lib.from_cef_string(message);
            let src = host.lib.from_cef_string(source);
            let lvl = match level {
                4 => "error",
                3 => "warning",
                1 => "debug",
                _ => "log",
            };
            if let Some(tab) = host.tabs.get_mut(&tag.session) {
                if tab.console.len() >= MAX_RECORDS {
                    tab.console.pop_front();
                }
                tab.console.push_back(json!({
                    "level": lvl,
                    "text": msg,
                    "url": src,
                    "line": line,
                    "time": now_ms(),
                }));
            }
        });
    }
    unsafe { cef_release(browser) };
    0
}

unsafe extern "C" fn display_on_cursor_change(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    _cursor: usize,
    cef_type: c_int,
    _custom: *const c_void,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_DISPLAY_HANDLER, HandlerTag>)).state };
    if !tag.dock {
        let code = cursor_code_from_cef(cef_type);
        with_host(|host| {
            host.writer.send_json(&json!({
                "op": "cursor",
                "session": tag.session,
                "code": code,
            }));
        });
    }
    unsafe { cef_release(browser) };
    0
}

unsafe extern "C" fn request_on_before_browse(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    frame: *mut c_void,
    request: *mut c_void,
    _user_gesture: c_int,
    _is_redirect: c_int,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_REQUEST_HANDLER, HandlerTag>)).state };
    let main = !tag.dock && !frame.is_null() && unsafe { frame_is_main(frame) };
    let mut block = 0;
    let mut scheme = None;
    if !request.is_null() {
        with_host(|host| {
            let url = host.lib.take_userfree_string(unsafe { request_get_url(request) });
            if main
                && (url.starts_with("http://") || url.starts_with("https://"))
                && !local_address(&url)
                && let Some(tab) = host.tabs.get_mut(&tag.session).filter(|tab| tab.local_only)
            {
                block = 1;
                tab.error = Some(LOCAL_ERROR.to_owned());
                tab.loading = false;
                emit_state(&host.writer, tab);
            } else if !url.is_empty()
                && !url.starts_with("http://")
                && !url.starts_with("https://")
                && !url.starts_with("about:")
                && !url.starts_with("devtools://")
                && !url.starts_with("chrome-devtools://")
                && !url.starts_with("data:")
                && !url.starts_with("blob:")
            {
                block = 1;
            } else if main && let Some(tab) = host.tabs.get_mut(&tag.session) {
                // Before the page commits, however the navigation started; redirects come here too.
                scheme = tab.queue_scheme(&url);
            }
        });
    }
    dispatch_cdp(&tag.session, scheme);
    unsafe {
        cef_release(request);
        cef_release(frame);
        cef_release(browser);
    }
    block
}

/// CEF's download ids are its own process's, so the key names the host too.
fn download_key(item: *mut c_void) -> String {
    format!("cef:{}:{}", std::process::id(), unsafe { download_id(item) })
}

/// Saves a preview's download in the Downloads folder; returning 0 lets the
/// Alloy runtime cancel it (DevTools' own saves).
unsafe extern "C" fn download_on_before(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    item: *mut c_void,
    suggested: *const CefString,
    callback: *mut c_void,
) -> c_int {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_DOWNLOAD_HANDLER, HandlerTag>)).state };
    let chosen = (!tag.dock && !item.is_null() && !callback.is_null())
        .then(|| {
            with_host(|host| {
                let name = host.lib.from_cef_string(suggested);
                let url = host.lib.take_userfree_string(unsafe { download_url(item) });
                let path = super::downloads::target(&name, &url)?.to_string_lossy().into_owned();
                let total = u64::try_from(unsafe { download_total_bytes(item) }).ok().filter(|&n| n > 0);
                host.writer.send_json(&json!({
                    "op": "download", "session": tag.session, "key": download_key(item),
                    "phase": "start", "path": path, "url": url, "total": total,
                }));
                Some((host.lib, path))
            })
            .flatten()
        })
        .flatten();
    // Continue can report the download's first update at once, which borrows the host again.
    let handled = chosen.is_some();
    if let Some((lib, path)) = chosen {
        let mut cef_path = lib.to_cef_string(&path);
        unsafe { before_download_continue(callback, &cef_path) };
        lib.clear_cef_string(&mut cef_path);
    }
    unsafe {
        cef_release(callback);
        cef_release(item);
        cef_release(browser);
    }
    handled as c_int
}

unsafe extern "C" fn download_on_updated(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    item: *mut c_void,
    callback: *mut c_void,
) {
    let tag = unsafe { &(*(self_ptr as *mut CefObj<SIZE_DOWNLOAD_HANDLER, HandlerTag>)).state };
    if !tag.dock && !item.is_null() {
        with_host(|host| {
            let (phase, error) = if unsafe { download_is_complete(item) } {
                ("done", None)
            } else if unsafe { download_is_canceled(item) } {
                ("failed", Some("Canceled"))
            } else if unsafe { download_is_interrupted(item) } {
                // Chromium's download interrupt reasons.
                let error = match unsafe { download_interrupt_reason(item) } {
                    3 => "Not enough disk space",
                    20..=24 => "Network error",
                    40 | 41 => "Canceled",
                    _ => "Download failed",
                };
                ("failed", Some(error))
            } else {
                ("progress", None)
            };
            if phase != "progress" {
                let path = host.lib.take_userfree_string(unsafe { download_full_path(item) });
                if !path.is_empty() {
                    super::downloads::release(std::path::Path::new(&path));
                }
            }
            let received = u64::try_from(unsafe { download_received_bytes(item) }).unwrap_or(0);
            let total = u64::try_from(unsafe { download_total_bytes(item) }).ok().filter(|&n| n > 0);
            host.writer.send_json(&json!({
                "op": "download", "session": tag.session, "key": download_key(item),
                "phase": phase, "error": error, "received": received, "total": total,
            }));
        });
    }
    unsafe {
        cef_release(callback);
        cef_release(item);
        cef_release(browser);
    }
}

unsafe extern "C" fn devtools_on_message(
    self_ptr: *mut c_void,
    browser: *mut c_void,
    message: *const c_void,
    message_size: usize,
) -> c_int {
    let session =
        unsafe { (&(*(self_ptr as *mut CefObj<SIZE_DEVTOOLS_OBSERVER, String>)).state).clone() };
    if !message.is_null() && message_size > 0 {
        let slice = unsafe { std::slice::from_raw_parts(message as *const u8, message_size) };
        if let Ok(v) = serde_json::from_slice::<Value>(slice) {
            if v["method"] == "Runtime.bindingCalled" && v["params"]["name"] == "__kavexScroll" {
                refresh_after_scroll(&session);
            }
            let cb_and_result = with_host(|host| {
                let tab = host.tabs.get_mut(&session)?;
                if let Some(id) = v["id"].as_i64() {
                    let cb = tab.cdp_pending.remove(&id)?;
                    let res = if let Some(err) = v.get("error") {
                        Err(err["message"]
                            .as_str()
                            .unwrap_or("CDP error")
                            .to_owned())
                    } else {
                        Ok(v["result"].clone())
                    };
                    return Some((cb, res));
                }
                if let Some(method) = v["method"].as_str() {
                    match method {
                        "Network.responseReceived" => {
                            let resp = &v["params"]["response"];
                            if tab.network.len() >= MAX_RECORDS {
                                tab.network.pop_front();
                            }
                            tab.network.push_back(json!({
                                "url": resp["url"].as_str().unwrap_or(""),
                                "status": resp["status"].as_u64().unwrap_or(0),
                                "method": "GET",
                                "resourceType": v["params"]["type"].as_str().unwrap_or("other"),
                                "time": now_ms(),
                            }));
                        }
                        "Network.loadingFailed" => {
                            if tab.network.len() >= MAX_RECORDS {
                                tab.network.pop_front();
                            }
                            tab.network.push_back(json!({
                                "url": "",
                                "status": 0,
                                "error": v["params"]["errorText"].as_str().unwrap_or("failed"),
                                "resourceType": v["params"]["type"].as_str().unwrap_or("other"),
                                "time": now_ms(),
                            }));
                        }
                        _ => {}
                    }
                }
                None
            })
            .flatten();
            if let Some((cb, res)) = cb_and_result {
                cb(res);
            }
        }
    }
    unsafe { cef_release(browser) };
    1
}

fn create_devtools_observer(session: String) -> *mut CefObj<SIZE_DEVTOOLS_OBSERVER, String> {
    let obs = CefObj::<SIZE_DEVTOOLS_OBSERVER, String>::alloc(session);
    unsafe {
        (*obs).set_fn(
            OFF_DEVTOOLS_ON_MESSAGE,
            devtools_on_message
                as unsafe extern "C" fn(*mut c_void, *mut c_void, *const c_void, usize) -> c_int,
        );
    }
    obs
}

fn create_client(
    session: String,
    dock: bool,
    geom: Arc<Mutex<(u32, u32, f32)>>,
) -> *mut CefObj<SIZE_CLIENT, ClientData> {
    let tag = HandlerTag { session, dock, geom };

    let render = CefObj::<SIZE_RENDER_HANDLER, HandlerTag>::alloc(tag.clone());
    unsafe {
        (*render).set_fn(
            OFF_RENDER_GET_VIEW_RECT,
            render_get_view_rect as unsafe extern "C" fn(*mut c_void, *mut c_void, *mut CefRect),
        );
        (*render).set_fn(
            OFF_RENDER_GET_SCREEN_INFO,
            render_get_screen_info
                as unsafe extern "C" fn(*mut c_void, *mut c_void, *mut CefScreenInfo) -> c_int,
        );
        (*render).set_fn(
            OFF_RENDER_ON_POPUP_SHOW,
            render_on_popup_show as unsafe extern "C" fn(*mut c_void, *mut c_void, c_int),
        );
        (*render).set_fn(
            OFF_RENDER_ON_POPUP_SIZE,
            render_on_popup_size as unsafe extern "C" fn(*mut c_void, *mut c_void, *const CefRect),
        );
        (*render).set_fn(
            OFF_RENDER_ON_PAINT,
            render_on_paint
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    c_int,
                    usize,
                    *const CefRect,
                    *const c_void,
                    c_int,
                    c_int,
                ),
        );
    }

    let life_span = CefObj::<SIZE_LIFE_SPAN_HANDLER, HandlerTag>::alloc(tag.clone());
    unsafe {
        (*life_span).set_fn(
            OFF_LIFE_SPAN_ON_BEFORE_POPUP,
            life_span_on_before_popup
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                    c_int,
                    *const CefString,
                    *const CefString,
                    c_int,
                    c_int,
                    *const c_void,
                    *mut c_void,
                    *mut *mut c_void,
                    *mut c_void,
                    *mut *mut c_void,
                    *mut c_int,
                ) -> c_int,
        );
        (*life_span).set_fn(
            OFF_LIFE_SPAN_ON_AFTER_CREATED,
            life_span_on_after_created as unsafe extern "C" fn(*mut c_void, *mut c_void),
        );
        (*life_span).set_fn(
            OFF_LIFE_SPAN_ON_BEFORE_CLOSE,
            life_span_on_before_close as unsafe extern "C" fn(*mut c_void, *mut c_void),
        );
    }

    let load = CefObj::<SIZE_LOAD_HANDLER, HandlerTag>::alloc(tag.clone());
    unsafe {
        (*load).set_fn(
            OFF_LOAD_ON_LOADING_STATE,
            load_on_loading_state_change
                as unsafe extern "C" fn(*mut c_void, *mut c_void, c_int, c_int, c_int),
        );
        (*load).set_fn(
            OFF_LOAD_ON_LOAD_START,
            load_on_load_start as unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, c_int),
        );
        (*load).set_fn(
            OFF_LOAD_ON_LOAD_END,
            load_on_load_end as unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, c_int),
        );
        (*load).set_fn(
            OFF_LOAD_ON_LOAD_ERROR,
            load_on_load_error
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                    c_int,
                    *const CefString,
                    *const CefString,
                ),
        );
    }

    let display = CefObj::<SIZE_DISPLAY_HANDLER, HandlerTag>::alloc(tag.clone());
    unsafe {
        (*display).set_fn(
            OFF_DISPLAY_ON_ADDRESS,
            display_on_address_change
                as unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *const CefString),
        );
        (*display).set_fn(
            OFF_DISPLAY_ON_TITLE,
            display_on_title_change
                as unsafe extern "C" fn(*mut c_void, *mut c_void, *const CefString),
        );
        (*display).set_fn(
            OFF_DISPLAY_ON_CONSOLE,
            display_on_console_message
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    c_int,
                    *const CefString,
                    *const CefString,
                    c_int,
                ) -> c_int,
        );
        (*display).set_fn(
            OFF_DISPLAY_ON_CURSOR,
            display_on_cursor_change
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    usize,
                    c_int,
                    *const c_void,
                ) -> c_int,
        );
    }

    let jsdialog = CefObj::<SIZE_JSDIALOG_HANDLER, HandlerTag>::alloc(tag.clone());
    unsafe {
        (*jsdialog).set_fn(
            OFF_JSDIALOG_ON_JSDIALOG,
            jsdialog_on_jsdialog
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *const CefString,
                    c_int,
                    *const CefString,
                    *const CefString,
                    *mut c_void,
                    *mut c_int,
                ) -> c_int,
        );
        (*jsdialog).set_fn(
            OFF_JSDIALOG_ON_BEFORE_UNLOAD,
            jsdialog_on_before_unload
                as unsafe extern "C" fn(*mut c_void, *mut c_void, *const CefString, c_int, *mut c_void) -> c_int,
        );
        (*jsdialog).set_fn(
            OFF_JSDIALOG_ON_RESET,
            jsdialog_on_reset as unsafe extern "C" fn(*mut c_void, *mut c_void),
        );
    }

    let download = CefObj::<SIZE_DOWNLOAD_HANDLER, HandlerTag>::alloc(tag.clone());
    unsafe {
        (*download).set_fn(
            OFF_DOWNLOAD_ON_BEFORE,
            download_on_before
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                    *const CefString,
                    *mut c_void,
                ) -> c_int,
        );
        (*download).set_fn(
            OFF_DOWNLOAD_ON_UPDATED,
            download_on_updated
                as unsafe extern "C" fn(*mut c_void, *mut c_void, *mut c_void, *mut c_void),
        );
    }

    let request = CefObj::<SIZE_REQUEST_HANDLER, HandlerTag>::alloc(tag);
    unsafe {
        (*request).set_fn(
            OFF_REQUEST_ON_BEFORE_BROWSE,
            request_on_before_browse
                as unsafe extern "C" fn(
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                    *mut c_void,
                    c_int,
                    c_int,
                ) -> c_int,
        );
    }

    let client = CefObj::<SIZE_CLIENT, ClientData>::alloc(ClientData {
        render: render as *mut c_void,
        life_span: life_span as *mut c_void,
        load: load as *mut c_void,
        display: display as *mut c_void,
        request: request as *mut c_void,
        jsdialog: jsdialog as *mut c_void,
        download: download as *mut c_void,
    });
    unsafe {
        (*client).set_fn(
            OFF_CLIENT_GET_RENDER,
            client_get_render as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
        (*client).set_fn(
            OFF_CLIENT_GET_LIFE_SPAN,
            client_get_life_span as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
        (*client).set_fn(
            OFF_CLIENT_GET_LOAD,
            client_get_load as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
        (*client).set_fn(
            OFF_CLIENT_GET_DISPLAY,
            client_get_display as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
        (*client).set_fn(
            OFF_CLIENT_GET_REQUEST,
            client_get_request as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
        (*client).set_fn(
            OFF_CLIENT_GET_JSDIALOG,
            client_get_jsdialog as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
        (*client).set_fn(
            OFF_CLIENT_GET_DOWNLOAD,
            client_get_download as unsafe extern "C" fn(*mut c_void) -> *mut c_void,
        );
    }
    client
}

// ---------- Host Request & Input Dispatch (TID_UI) ----------

fn ensure_tab_entry(
    host: &mut HostState,
    session: &str,
    params: &Value,
) -> Option<(&'static CefLib, Arc<Mutex<(u32, u32, f32)>>)> {
    if host.tabs.contains_key(session) {
        return None;
    }
    let sid = params["_surfaceId"].as_u64().unwrap_or(1);
    let dock_sid = params["_dockSurfaceId"].as_u64().unwrap_or(sid + 100_000);
    let w = params["_width"].as_u64().unwrap_or(1000).max(1) as u32;
    let h = params["_height"].as_u64().unwrap_or(700).max(1) as u32;
    let s = params["_scale"].as_f64().unwrap_or(1.0).clamp(0.5, 4.0) as f32;
    let dw = params["_dockWidth"].as_u64().unwrap_or(800).max(1) as u32;
    let dh = params["_dockHeight"].as_u64().unwrap_or(320).max(1) as u32;
    let ds = params["_dockScale"].as_f64().unwrap_or(s as f64).clamp(0.5, 4.0) as f32;
    let visible = params["_visible"].as_bool().unwrap_or(true);
    let main_geom = Arc::new(Mutex::new((w, h, s)));
    let dock_geom = Arc::new(Mutex::new((dw, dh, ds)));

    host.tabs.insert(
        session.to_owned(),
        CefTab {
            session: session.to_owned(),
            main: OsrSurfaceState {
                surface_id: sid,
                width: w,
                height: h,
                scale: s,
                geom: main_geom.clone(),
                shm: None,
                popup: None,
                pending_hover: None,
                wheel_remainder: Default::default(),
                next_slot: 0,
                browser: ptr::null_mut(),
            },
            dock: OsrSurfaceState {
                surface_id: dock_sid,
                width: dw,
                height: dh,
                scale: ds,
                geom: dock_geom,
                shm: None,
                popup: None,
                pending_hover: None,
                wheel_remainder: Default::default(),
                next_slot: 0,
                browser: ptr::null_mut(),
            },
            dock_open: false,
            visible,
            inspecting: false,
            passing: false,
            url: String::new(),
            title: String::new(),
            loading: false,
            can_go_back: false,
            can_go_forward: false,
            error: None,
            console: VecDeque::new(),
            network: VecDeque::new(),
            annotations: AnnotationGeometry::default(),
            region_evidence: HashMap::new(),
            emulation: Value::Null,
            schemes: Value::Null,
            scheme: "system",
            devtools_reg: ptr::null_mut(),
            next_cdp_id: 1,
            cdp_pending: HashMap::new(),
            pending_create: Vec::new(),
            pending_nav: None,
            inspector: Default::default(),
            local_only: false,
            dialog: ptr::null_mut(),
        },
    );
    Some((host.lib, main_geom))
}

fn take_browser_ref(host: &HostState, session: &str, dock: bool) -> *mut c_void {
    let Some(tab) = host.tabs.get(session) else {
        return ptr::null_mut();
    };
    let b = if dock { tab.dock.browser } else { tab.main.browser };
    if !b.is_null() {
        unsafe { cef_add_ref(b) };
    }
    b
}

// XKB sends modifier changes separately from ordinary key events. Canvas tools
// listen for these edges even when no letter follows (for example Shift-drag).
#[derive(Default)]
pub(super) struct PageModifiers([Option<u32>; 4]);

impl PageModifiers {
    pub(super) fn update(&mut self, session: &Session, dock: bool, state: gpui::Modifiers) {
        let keys = [
            ("shift", state.shift),
            ("control", state.control),
            ("alt", state.alt),
            ("meta", state.platform),
        ];
        for (code, (key, down)) in self.0.iter_mut().zip(keys) {
            if code.is_some() == down {
                continue;
            }
            let native = if down {
                *code.insert(gpui_linux::current_xkb_keycode().unwrap_or_default())
            } else {
                code.take().unwrap_or_default()
            };
            session.surface_input(dock, "key", json!({
                "kind": if down { "down" } else { "up" },
                "key": key, "nativeKeyCode": native, "modifiers": super::surface::modifiers(state),
            }));
        }
    }
}

fn cef_modifiers(mods: &Value) -> u32 {
    let mut flags = 0u32;
    if let Some(arr) = mods.as_array() {
        for m in arr.iter().filter_map(Value::as_str) {
            match m {
                "shift" => flags |= EVENTFLAG_SHIFT_DOWN,
                "control" => flags |= EVENTFLAG_CONTROL_DOWN,
                "alt" => flags |= EVENTFLAG_ALT_DOWN,
                "meta" => flags |= EVENTFLAG_COMMAND_DOWN,
                _ => {}
            }
        }
    }
    flags
}

fn dispatch_pointer_to_browser(session: &str, dock: bool, browser: *mut c_void, params: &Value) {
    if browser.is_null() {
        return;
    }
    let host = unsafe { browser_get_host(browser) };
    if host.is_null() {
        return;
    }
    let kind = params["kind"].as_str().unwrap_or("");
    let x = params["x"].as_f64().unwrap_or(0.0).round() as c_int;
    let y = params["y"].as_f64().unwrap_or(0.0).round() as c_int;
    let mut mods = cef_modifiers(&params["modifiers"]);
    let (btn, pressed) = match params["button"].as_str() {
        Some("middle") => (MBT_MIDDLE, EVENTFLAG_MIDDLE_MOUSE_BUTTON),
        Some("right") => (MBT_RIGHT, EVENTFLAG_RIGHT_MOUSE_BUTTON),
        Some("left") => (MBT_LEFT, EVENTFLAG_LEFT_MOUSE_BUTTON),
        _ => (MBT_LEFT, 0),
    };
    if matches!(kind, "down" | "move") {
        mods |= pressed;
    }
    let ev = CefMouseEvent {
        x,
        y,
        modifiers: mods,
    };
    let count = params["count"].as_i64().unwrap_or(1).max(1) as c_int;
    with_host(|state| {
        let Some(tab) = state.tabs.get_mut(session) else { return };
        let surf = if dock { &mut tab.dock } else { &mut tab.main };
        surf.pending_hover = (kind == "move" && pressed == 0
            && surf.popup.as_ref().is_none_or(|p| p.pixels.is_empty())).then_some(ev);
    });
    unsafe {
        match kind {
            "move" => host_send_mouse_move_event(host, &ev, false),
            "leave" | "clear" => host_send_mouse_move_event(host, &ev, true),
            "down" => {
                host_set_focus(host, true);
                host_send_mouse_click_event(host, &ev, btn, false, count);
            }
            "up" => host_send_mouse_click_event(host, &ev, btn, true, count),
            "wheel" => {
                // Only the native CEF API needs whole units. Keep fractional
                // motion on each axis until it adds up to a unit.
                let (dx, dy) = with_host(|state| {
                    let tab = state.tabs.get_mut(session)?;
                    let surf = if dock { &mut tab.dock } else { &mut tab.main };
                    Some(surf.wheel_remainder.accumulate(
                        -params["deltaX"].as_f64().unwrap_or(0.) as f32,
                        -params["deltaY"].as_f64().unwrap_or(0.) as f32,
                    ))
                }).flatten().unwrap_or_default();
                if dx != 0 || dy != 0 {
                    host_send_mouse_wheel_event(host, &ev, dx, dy);
                }
            }
            _ => {}
        }
        cef_release(host);
    }
}

fn dispatch_key_to_browser(browser: *mut c_void, params: &Value) {
    if browser.is_null() {
        return;
    }
    let host = unsafe { browser_get_host(browser) };
    if host.is_null() {
        return;
    }
    let kind = params["kind"].as_str().unwrap_or("down");
    let key = params["key"].as_str().unwrap_or("");
    let mut mods = cef_modifiers(&params["modifiers"]);
    if kind == "down" && params["repeat"] == true {
        mods |= EVENTFLAG_IS_REPEAT;
    }
    let (vk, ch) = super::native_common::chromium_virtual_key(key);
    let ch = params["text"].as_str().filter(|s| s.len() == 1)
        .map(|s| s.as_bytes()[0] as u16).or(ch);
    let mut ev = CefKeyEvent {
        kind: if kind == "up" {
            KEYEVENT_KEYUP
        } else {
            KEYEVENT_RAWKEYDOWN
        },
        modifiers: mods,
        windows_key_code: vk,
        // CEF derives KeyboardEvent.code from XKB. A Windows VK here
        // turns, for example, K into F9 on Linux.
        native_key_code: params["nativeKeyCode"].as_u64()
            .and_then(|code| c_int::try_from(code).ok()).unwrap_or_default(),
        character: ch.unwrap_or(0),
        unmodified_character: ch.unwrap_or(0),
        ..Default::default()
    };
    unsafe {
        host_send_key_event(host, &ev);
        if kind == "down"
            && (mods & (EVENTFLAG_CONTROL_DOWN | EVENTFLAG_ALT_DOWN | EVENTFLAG_COMMAND_DOWN)) == 0
            && let Some(c) = ch
            && (c == 0x0D || c >= 0x20)
        {
            ev.kind = KEYEVENT_CHAR;
            ev.windows_key_code = c.into();
            host_send_key_event(host, &ev);
        }
        cef_release(host);
    }
}

fn dispatch_text_to_session(session: &str, dock: bool, text: &str) {
    if text.is_empty() {
        return;
    }
    if !dock {
        let pkt = with_host(|host| {
            host.tabs
                .get_mut(session)?
                .queue_cdp("Input.insertText", json!({ "text": text }), None)
        })
        .flatten();
        dispatch_cdp(session, pkt);
        return;
    }
    let browser = with_host(|host| take_browser_ref(host, session, true)).unwrap_or(ptr::null_mut());
    if browser.is_null() {
        return;
    }
    let host = unsafe { browser_get_host(browser) };
    if !host.is_null() {
        for u in text.encode_utf16() {
            let ev = CefKeyEvent {
                kind: KEYEVENT_CHAR,
                windows_key_code: u as c_int,
                character: u,
                unmodified_character: u,
                ..Default::default()
            };
            unsafe { host_send_key_event(host, &ev) };
        }
        unsafe { cef_release(host) };
    }
    unsafe { cef_release(browser) };
}

// CDP evaluates a hover asynchronously. Keep at most one waiting move between
// explicit actions, and invalidate pending highlights when the pointer leaves.
#[derive(Default)]
struct InspectorInput {
    pointer: super::native_common::InspectorPointer,
    pending: VecDeque<InspectorQuery>,
    busy: bool,
    epoch: u64,
    reset_epoch: u64,
}

struct InspectorQuery {
    epoch: u64,
    at: (f64, f64),
    action: &'static str,
    direction: Option<&'static str>,
    modifiers: Value,
}

impl InspectorQuery {
    fn is_pick(&self) -> bool {
        matches!(self.action, "pick" | "pick-current")
    }
}

impl InspectorInput {
    fn reset(&mut self) {
        self.pointer = Default::default();
        self.pending.clear();
        self.epoch += 1;
        self.reset_epoch = self.epoch;
    }

    fn leave(&mut self) {
        self.pointer = Default::default();
        // A queued keyboard pick needs the preceding hover and parent/child
        // walks to resolve its target. Only the pick may surface after leave.
        let keep = self.pending.iter().rposition(InspectorQuery::is_pick).map_or(0, |i| i + 1);
        self.pending.truncate(keep);
        self.epoch += 1;
    }

    fn accepts(&self, query: &InspectorQuery) -> bool {
        query.epoch == self.epoch || (query.is_pick() && query.epoch >= self.reset_epoch)
    }

    fn hover(&mut self, x: f64, y: f64) {
        if !self.pointer.moved(x, y) {
            return;
        }
        if self.pending.back().is_some_and(|q| q.action == "hover") {
            self.pending.pop_back();
        }
        self.pending.push_back(InspectorQuery {
            epoch: self.epoch,
            at: (x, y), action: "hover", direction: None, modifiers: Value::Null,
        });
    }

    fn pick(&mut self, at: (f64, f64), modifiers: Value, walked: bool) {
        self.pending.push_back(InspectorQuery {
            epoch: self.epoch,
            at, action: if walked { "pick-current" } else { "pick" },
            direction: None, modifiers: super::native_common::pick_modifiers(&modifiers),
        });
    }

    fn key(&mut self, params: &Value) {
        let Some(at) = self.pointer.point else { return };
        if params["kind"] == "up" {
            return;
        }
        let direction = match params["key"].as_str().unwrap_or("").to_ascii_lowercase().as_str() {
            "up" | "arrowup" => "up",
            "down" | "arrowdown" => "down",
            "enter" | "return" => {
                self.pick(at, params["modifiers"].clone(), self.pointer.walked);
                return;
            }
            _ => return,
        };
        self.pointer.walked = true;
        self.pending.push_back(InspectorQuery {
            epoch: self.epoch,
            at, action: "walk", direction: Some(direction), modifiers: Value::Null,
        });
    }
}

fn run_inspector_query(session: &str) {
    let pkt = with_host(|host| {
        let tab = host.tabs.get_mut(session)?;
        if !tab.inspecting || !tab.visible || tab.passing || tab.main.browser.is_null() || tab.inspector.busy {
            return None;
        }
        let query = tab.inspector.pending.pop_front()?;
        tab.inspector.busy = true;
        let url = tab.url.clone();
        let sess = session.to_owned();
        tab.queue_read_page(
            json!({ "x": query.at.0, "y": query.at.1 }),
            json!(query.action),
            json!(query.direction),
            Value::Null,
            move |res| {
                let more = with_host(|host| {
                    let tab = host.tabs.get_mut(&sess)?;
                    tab.inspector.busy = false;
                    let picking = query.is_pick();
                    if tab.visible && tab.inspecting && !tab.passing && tab.url == url
                        && tab.inspector.accepts(&query)
                    {
                        let mut data = res.unwrap_or(Value::Null);
                        if data["element"].is_object() {
                            data["kind"] = json!(if picking { "pick" } else { "hover" });
                            data["url"] = json!(url);
                            data["viewport"] = json!({"width": tab.main.width, "height": tab.main.height});
                            if picking {
                                let mods = query.modifiers;
                                data["additive"] = json!(mods["shift"] == true || mods["alt"] == true);
                                data["modifiers"] = mods;
                            }
                        } else if !picking {
                            data = json!({"kind": "leave", "url": url});
                        } else {
                            data = Value::Null;
                        }
                        if !data.is_null() {
                            host.writer.send_json(&json!({
                                "op": "event", "session": sess, "event": "selection", "data": data,
                            }));
                        }
                    }
                    Some(!tab.inspector.pending.is_empty())
                }).flatten();
                if more == Some(true) {
                    run_inspector_query(&sess);
                }
            },
        )
    }).flatten();
    dispatch_cdp(session, pkt);
}

#[derive(Default)]
struct AnnotationGeometry {
    entries: Value,
    revision: u64,
    busy: bool,
    dirty: bool,
    last: Value,
}

impl AnnotationGeometry {
    fn clear(&mut self) {
        self.revision += 1;
        self.entries = Value::Null;
        self.last = Value::Null;
        self.dirty = false;
    }
}

fn refresh_after_scroll(session: &str) {
    let active = with_host(|host| {
        let tab = host.tabs.get_mut(session)?;
        if !tab.inspecting || !tab.visible { return None }
        if !tab.passing && let Some((x, y)) = tab.inspector.pointer.point {
            tab.inspector.hover(x, y);
        }
        Some(())
    }).flatten();
    if active.is_some() {
        run_inspector_query(session);
        refresh_annotations(session);
    }
}

// At most one geometry read can be in flight. A final scroll while it runs
// must schedule another read, even when the trackpad has already stopped.
fn refresh_annotations(session: &str) {
    let packet = with_host(|host| {
        let tab = host.tabs.get_mut(session)?;
        if !tab.inspecting || !tab.visible || tab.main.browser.is_null() || tab.annotations.entries.is_null() {
            return None;
        }
        if tab.annotations.busy {
            tab.annotations.dirty = true;
            return None;
        }
        tab.annotations.busy = true;
        let revision = tab.annotations.revision;
        let sess = session.to_owned();
        tab.queue_read_page(Value::Null, json!("geometry"), Value::Null, tab.annotations.entries.clone(), move |res| {
            let again = with_host(|host| {
                let tab = host.tabs.get_mut(&sess)?;
                let ann = &mut tab.annotations;
                ann.busy = false;
                if tab.visible && tab.inspecting && revision == ann.revision
                    && let Ok(mut geometry) = res
                    && geometry["pins"].is_array() && geometry["selected"].is_array()
                {
                    geometry["viewport"] = json!({"width":tab.main.width, "height":tab.main.height});
                    geometry["url"] = json!(tab.url);
                    geometry["nextNumber"] = ann.entries["nextNumber"].clone();
                    if geometry != ann.last {
                        host.writer.send_json(&json!({
                            "op":"event", "session":sess, "event":"annotations", "data":geometry,
                        }));
                        if geometry["anchor"].is_object() && geometry["anchor"] != ann.last["anchor"] {
                            let mut anchor = geometry["anchor"].clone();
                            anchor["kind"] = json!("anchor");
                            anchor["viewport"] = geometry["viewport"].clone();
                            anchor["url"] = geometry["url"].clone();
                            host.writer.send_json(&json!({
                                "op":"event", "session":sess, "event":"selection", "data":anchor,
                            }));
                        }
                        ann.last = geometry;
                    }
                }
                Some(std::mem::take(&mut ann.dirty))
            }).flatten();
            if again == Some(true) { refresh_annotations(&sess); }
        })
    }).flatten();
    dispatch_cdp(session, packet);
}

fn handle_host_fire(session: &str, method: &str, params: Value) {
    match method {
        "focus" => {
            // OSR has no native child window to notify Chromium of a blur.
            let dock = params["dock"] == true;
            let browser = with_host(|host| {
                if params["focused"] != true && let Some(tab) = host.tabs.get_mut(session) {
                    let surf = if dock { &mut tab.dock } else { &mut tab.main };
                    surf.pending_hover = None;
                }
                take_browser_ref(host, session, dock)
            }).unwrap_or(ptr::null_mut());
            if !browser.is_null() {
                unsafe {
                    let host = browser_get_host(browser);
                    if !host.is_null() {
                        host_set_focus(host, params["focused"] == true);
                        cef_release(host);
                    }
                    cef_release(browser);
                }
            }
        }
        "pointer" => {
            let kind = params["kind"].as_str().unwrap_or("");
            if kind == "wheel" {
                let packet = with_host(|host| host.tabs.get_mut(session)?.queue_page_wheel(&params))
                    .flatten();
                if dispatch_cdp(session, packet) {
                    return;
                }
            }
            let browser = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                if !tab.inspecting || tab.passing || kind == "wheel" {
                    return Some(take_browser_ref(host, session, false));
                }
                tab.main.pending_hover = None;
                let input = &mut tab.inspector;
                if matches!(kind, "leave" | "clear") {
                    input.leave();
                    host.writer.send_json(&json!({
                        "op": "event", "session": session, "event": "selection",
                        "data": {"kind": "leave", "url": tab.url},
                    }));
                    return None;
                }
                let x = params["x"].as_f64()?;
                let y = params["y"].as_f64()?;
                let left = params["button"].as_str().unwrap_or("left") == "left";
                match kind {
                    "move" => input.hover(x, y),
                    "down" if left => input.pointer.down(x, y, params["modifiers"].clone()),
                    "up" if left => {
                        if let Some((px, py, mods)) = input.pointer.up(x, y) {
                            input.pick((px, py), mods, input.pointer.walked);
                        }
                    }
                    "click" if left => input.pick((x, y), params["modifiers"].clone(), false),
                    _ => {}
                }
                None
            }).flatten();
            if let Some(b) = browser {
                if !b.is_null() {
                    dispatch_pointer_to_browser(session, false, b, &params);
                    unsafe { cef_release(b) };
                }
            } else {
                run_inspector_query(session);
            }
        }
        "devtoolsPointer" => {
            let b = with_host(|host| take_browser_ref(host, session, true)).unwrap_or(ptr::null_mut());
            if !b.is_null() {
                dispatch_pointer_to_browser(session, true, b, &params);
                unsafe { cef_release(b) };
            }
        }
        "key" => {
            // In Design mode "space" is the app's pass-through signal (held Ctrl), not a key.
            let inspecting = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                tab.main.pending_hover = None;
                if !tab.inspecting { return None }
                // The page saw these modifiers go down before Design mode
                // took the keyboard. Let PageModifiers finish the chord.
                if params["kind"] == "up"
                    && matches!(params["key"].as_str(), Some("shift" | "control" | "alt" | "meta"))
                {
                    return None;
                }
                if matches!(params["key"].as_str(), Some("space" | " ")) {
                    tab.passing = params["kind"] != "up";
                    tab.inspector.reset();
                } else if !tab.passing {
                    tab.inspector.key(&params);
                }
                Some(())
            }).flatten();
            if inspecting.is_some() {
                run_inspector_query(session);
                return;
            }
            let b = with_host(|host| take_browser_ref(host, session, false)).unwrap_or(ptr::null_mut());
            if !b.is_null() {
                dispatch_key_to_browser(b, &params);
                unsafe { cef_release(b) };
            }
        }
        "devtoolsKey" => {
            let b = with_host(|host| {
                if let Some(tab) = host.tabs.get_mut(session) {
                    tab.dock.pending_hover = None;
                }
                take_browser_ref(host, session, true)
            }).unwrap_or(ptr::null_mut());
            if !b.is_null() {
                dispatch_key_to_browser(b, &params);
                unsafe { cef_release(b) };
            }
        }
        "text" => {
            let txt = params["text"].as_str().unwrap_or("");
            dispatch_text_to_session(session, false, txt);
        }
        "devtoolsText" => {
            let txt = params["text"].as_str().unwrap_or("");
            dispatch_text_to_session(session, true, txt);
        }
        "clipboard" | "devtoolsClipboard" => {
            let dock = method == "devtoolsClipboard";
            match params["action"].as_str() {
                Some("paste") => {
                    if let Some(txt) = params["text"].as_str() {
                        dispatch_text_to_session(session, dock, txt);
                    }
                }
                Some("selectAll") => {
                    if !dock {
                        let pkt = with_host(|host| {
                            host.tabs
                                .get_mut(session)?
                                .queue_eval_js(SELECT_ALL_JS.to_owned(), |_| {})
                        })
                        .flatten();
                        dispatch_cdp(session, pkt);
                    } else {
                        let b = with_host(|host| take_browser_ref(host, session, true))
                            .unwrap_or(ptr::null_mut());
                        if !b.is_null() {
                            dispatch_key_to_browser(
                                b,
                                &json!({ "kind": "down", "key": "a", "modifiers": ["control"] }),
                            );
                            dispatch_key_to_browser(
                                b,
                                &json!({ "kind": "up", "key": "a", "modifiers": ["control"] }),
                            );
                            unsafe { cef_release(b) };
                        }
                    }
                }
                _ => {}
            }
        }
        "annotations" => {
            with_host(|host| {
                let Some(tab) = host.tabs.get_mut(session) else { return };
                if params["url"] != tab.url || !tab.inspecting || !tab.visible { return }
                let items = |field: &str| {
                    params[field].as_array().into_iter().flatten().take(MAX_ANNOTATIONS).cloned().collect::<Vec<_>>()
                };
                let pins = items("pins");
                let selected = items("selected");
                tab.annotations.clear();
                if pins.is_empty() && selected.is_empty() {
                    host.writer.send_json(&json!({"op":"event", "session":session, "event":"annotations",
                        "data":{"pins":[], "selected":[], "url":tab.url, "nextNumber":1}}));
                    return;
                }
                let mut entries = super::native_common::annotation_entries(&pins, &selected, &tab.region_evidence);
                entries["nextNumber"] = json!(super::native_common::next_pin_number(&pins));
                tab.annotations.entries = entries;
            });
            refresh_annotations(session);
        }
        _ => {}
    }
}

fn handle_host_request(req_id: u64, session: &str, method: &str, params: Value) {
    let writer = match with_host(|h| h.writer.clone()) {
        Some(w) => w,
        None => return,
    };

    if method == "dialog" {
        let Some((callback, lib)) = take_dialog(session).zip(with_host(|host| host.lib)) else {
            return reply_err(&writer, req_id, "The page isn't showing a dialog.");
        };
        let mut input = lib.to_cef_string(params["text"].as_str().unwrap_or_default());
        unsafe {
            jsdialog_continue(callback, params["accept"] == true, &input);
            cef_release(callback);
        }
        lib.clear_cef_string(&mut input);
        writer.send_json(&json!({ "op": "event", "session": session, "event": "dialog", "data": null }));
        // Chromium reports nothing for a navigation the page's beforeunload prompt refused.
        if let Some(url) = params["stay"].as_str() {
            with_host(|host| {
                let Some(tab) = host.tabs.get_mut(session) else { return };
                tab.url = url.to_owned();
                tab.loading = false;
                emit_state(&host.writer, tab);
                if let Some(nav) = tab.pending_nav.take() {
                    reply_ok(&host.writer, nav.req_id, tab.state_json());
                }
            });
        }
        return reply_ok(&writer, req_id, json!({ "ok": true }));
    }
    if method == "close" {
        dismiss_dialog(session);
    }

    if matches!(method, "state" | "close") {
        let close_browser_ref = with_host(|host| {
            let Some(tab) = host.tabs.get_mut(session) else {
                if method == "state" {
                    reply_ok(
                        &host.writer,
                        req_id,
                        json!({
                            "url": "", "title": "", "loading": false,
                            "canGoBack": false, "canGoForward": false,
                            "error": null, "inspecting": false, "local": false,
                        }),
                    );
                } else {
                    reply_ok(&host.writer, req_id, json!({"closed": true}));
                }
                return Some(ptr::null_mut());
            };
            if method == "state" {
                reply_ok(&host.writer, req_id, tab.state_json());
                return Some(ptr::null_mut());
            }
            let b = take_browser_ref(host, session, false);
            reply_ok(&host.writer, req_id, json!({"closed": true}));
            Some(b)
        })
        .flatten();
        if let Some(b) = close_browser_ref {
            if !b.is_null() {
                let h = unsafe { browser_get_host(b) };
                if !h.is_null() {
                    unsafe {
                        host_close_browser(h, true);
                        cef_release(h);
                    }
                }
                unsafe { cef_release(b) };
            }
            return;
        }
    }

    // Ensure browser instance exists (call `create_browser` AFTER dropping HOST borrow!).
    let create_info = with_host(|host| {
        let need_create = ensure_tab_entry(host, session, &params);
        let tab = host.tabs.get_mut(session).unwrap();
        if tab.main.browser.is_null() {
            tab.pending_create
                .push((req_id, method.to_owned(), params.clone()));
            (false, need_create)
        } else {
            (true, None)
        }
    });
    match create_info {
        Some((true, _)) => {}
        Some((false, Some((lib, geom)))) => {
            let win_info = CefWindowInfo::new_windowless();
            let settings = CefBrowserSettings::new(60, OPAQUE_BG);
            let client = create_client(session.to_owned(), false, geom);
            let mut initial_url = lib.to_cef_string("about:blank");
            let ok = unsafe {
                (lib.create_browser)(
                    &win_info,
                    client as *mut c_void,
                    &initial_url,
                    &settings,
                    ptr::null_mut(),
                    ptr::null_mut(),
                )
            };
            lib.clear_cef_string(&mut initial_url);
            if ok == 0 {
                reply_err(&writer, req_id, "failed to create CEF browser");
            }
            return;
        }
        _ => return,
    }

    // Local-only safety check for agent commands.
    let local_only = params["localOnly"] == true;
    if local_only {
        let allowed = with_host(|host| {
            host.tabs.get(session).is_some_and(|t| {
                if method == "navigate" {
                    params["url"].as_str().is_some_and(local_address)
                } else {
                    local_address(&t.url)
                }
            })
        })
        .unwrap_or(false);
        if !allowed {
            reply_err(&writer, req_id, LOCAL_ERROR);
            return;
        }
    }

    if params["schemes"].is_object() {
        with_host(|host| {
            if let Some(tab) = host.tabs.get_mut(session) {
                tab.schemes = params["schemes"].clone();
            }
        });
    }

    match method {
        "navigate" => {
            let Some(raw_url) = params["url"].as_str() else {
                reply_err(&writer, req_id, "navigate requires url");
                return;
            };
            let url = match normalize_url(raw_url) {
                Ok(u) => u,
                Err(e) => {
                    reply_err(&writer, req_id, e);
                    return;
                }
            };
            let nav_target = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                if let Some(prev) = tab.pending_nav.take() {
                    reply_ok(&host.writer, prev.req_id, tab.state_json());
                }
                tab.url = url.clone();
                tab.local_only = local_only;
                tab.inspector.reset();
                tab.loading = true;
                tab.error = None;
                tab.pending_nav = Some(PendingNav {
                    req_id,
                    started: false,
                });
                emit_state(&host.writer, tab);
                let lib = host.lib;
                let sess_timeout = session.to_owned();
                std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_secs(15));
                    post_ui_task(lib, move || {
                        with_host(|host| {
                            if let Some(tab) = host.tabs.get_mut(&sess_timeout)
                                && tab.pending_nav.as_ref().is_some_and(|n| n.req_id == req_id)
                                && let Some(nav) = tab.pending_nav.take()
                            {
                                reply_ok(&host.writer, nav.req_id, tab.state_json());
                            }
                        });
                    });
                });
                let b = take_browser_ref(host, session, false);
                Some((lib, b))
            })
            .flatten();
            if let Some((lib, b)) = nav_target
                && !b.is_null()
            {
                let frame = unsafe { browser_get_main_frame(b) };
                if !frame.is_null() {
                    let mut cef_url = lib.to_cef_string(&url);
                    unsafe {
                        frame_load_url(frame, &cef_url);
                        cef_release(frame);
                    }
                    lib.clear_cef_string(&mut cef_url);
                }
                unsafe { cef_release(b) };
            }
        }
        "back" => {
            let info = with_host(|host| {
                let state = host.tabs.get(session)?.state_json();
                Some((take_browser_ref(host, session, false), state))
            })
            .flatten();
            if let Some((b, state)) = info {
                if !b.is_null() {
                    if unsafe { browser_can_go_back(b) } {
                        unsafe { browser_go_back(b) };
                    }
                    unsafe { cef_release(b) };
                }
                reply_ok(&writer, req_id, state);
            }
        }
        "forward" => {
            let info = with_host(|host| {
                let state = host.tabs.get(session)?.state_json();
                Some((take_browser_ref(host, session, false), state))
            })
            .flatten();
            if let Some((b, state)) = info {
                if !b.is_null() {
                    if unsafe { browser_can_go_forward(b) } {
                        unsafe { browser_go_forward(b) };
                    }
                    unsafe { cef_release(b) };
                }
                reply_ok(&writer, req_id, state);
            }
        }
        "reload" | "restart" => {
            let info = with_host(|host| {
                let state = host.tabs.get(session)?.state_json();
                Some((take_browser_ref(host, session, false), state))
            })
            .flatten();
            if let Some((b, state)) = info {
                if !b.is_null() {
                    unsafe {
                        if method == "reload" && params["ignoreCache"] == true {
                            browser_reload_ignore_cache(b);
                        } else {
                            browser_reload(b);
                        }
                        cef_release(b);
                    }
                }
                reply_ok(&writer, req_id, state);
            }
        }
        "stop" => {
            let info = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                tab.loading = false;
                emit_state(&host.writer, tab);
                let state = tab.state_json();
                let b = take_browser_ref(host, session, false);
                Some((b, state))
            })
            .flatten();
            if let Some((b, state)) = info {
                if !b.is_null() {
                    unsafe {
                        browser_stop_load(b);
                        cef_release(b);
                    }
                }
                reply_ok(&writer, req_id, state);
            }
        }
        "history" => {
            let w = writer.clone();
            let pkt = with_host(|host| {
                host.tabs.get_mut(session)?.queue_cdp(
                    "Page.getNavigationHistory",
                    json!({}),
                    Some(Box::new(move |res| match res {
                        Ok(v) => reply_ok(&w, req_id, v),
                        Err(e) => reply_err(&w, req_id, e),
                    })),
                )
            })
            .flatten();
            dispatch_cdp(session, pkt);
        }
        "inspect" => {
            with_host(|host| {
                if let Some(tab) = host.tabs.get_mut(session) {
                    let enabled = params["enabled"].as_bool().unwrap_or(!tab.inspecting);
                    tab.inspector.reset();
                    tab.inspecting = enabled;
                    if !enabled { tab.annotations.clear(); }
                    tab.passing = false;
                    emit_state(&host.writer, tab);
                    if !enabled {
                        host.writer.send_json(&json!({
                            "op": "event",
                            "session": session,
                            "event": "selection",
                            "data": {"kind": "clear", "url": tab.url},
                        }));
                    }
                    reply_ok(&host.writer, req_id, tab.state_json());
                }
            });
        }
        "zoom" => {
            let factor = params["factor"].as_f64().filter(|f| f.is_finite()).unwrap_or(1.0).clamp(0.25, 5.0);
            let b = with_host(|host| take_browser_ref(host, session, false)).unwrap_or(ptr::null_mut());
            if !b.is_null() {
                unsafe {
                    let h = browser_get_host(b);
                    if !h.is_null() {
                        // CEF zoom levels are logarithmic: each step is 20%.
                        host_set_zoom_level(h, factor.ln() / 1.2f64.ln());
                        cef_release(h);
                    }
                    cef_release(b);
                }
            }
            reply_ok(&writer, req_id, json!({ "factor": factor }));
        }
        "find" => {
            let w = writer.clone();
            let pkt = with_host(|host| {
                host.tabs.get_mut(session)?.queue_read_page(
                    Value::Null,
                    json!("find"),
                    Value::Null,
                    params.clone(),
                    move |res| match res {
                        Ok(v) => reply_ok(&w, req_id, v),
                        Err(e) => reply_err(&w, req_id, e),
                    },
                )
            })
            .flatten();
            dispatch_cdp(session, pkt);
        }
        "snapshot" => {
            let w = writer.clone();
            let pkt = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                let url = tab.url.clone();
                let title = tab.title.clone();
                tab.queue_read_page(
                    Value::Null,
                    Value::Null,
                    Value::Null,
                    Value::Null,
                    move |res| match res {
                        Ok(mut v) => {
                            if v.is_object() {
                                if v["url"].as_str().unwrap_or("").is_empty() {
                                    v["url"] = json!(url);
                                }
                                if v["title"].as_str().unwrap_or("").is_empty() {
                                    v["title"] = json!(title);
                                }
                            }
                            reply_ok(&w, req_id, v);
                        }
                        Err(e) => reply_err(&w, req_id, e),
                    },
                )
            })
            .flatten();
            dispatch_cdp(session, pkt);
        }
        "script" => {
            let w = writer.clone();
            // `timeout` makes V8 stop a script that never returns.
            let evaluate = json!({
                "expression": params["expression"],
                "returnByValue": true,
                "timeout": params["timeout"],
            });
            let pkt = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                if local_only && params["restrict"] == true {
                    tab.local_only = true;
                }
                tab.queue_cdp(
                    "Runtime.evaluate",
                    evaluate,
                    Some(Box::new(move |res| match res {
                        Ok(v) if v.get("exceptionDetails").is_some() => {
                            let details = &v["exceptionDetails"];
                            let message = details["exception"]["description"].as_str().or_else(|| details["text"].as_str());
                            reply_err(&w, req_id, message.unwrap_or("The page script failed."))
                        }
                        Ok(v) => reply_ok(&w, req_id, v["result"]["value"].clone()),
                        Err(e) => reply_err(&w, req_id, e),
                    })),
                )
            })
            .flatten();
            dispatch_cdp(session, pkt);
        }
        "pick" => {
            let w = writer.clone();
            let sess = session.to_owned();
            let pkt = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                let vp_w = tab.main.width;
                let vp_h = tab.main.height;
                let url = tab.url.clone();
                let additive = params["additive"] == true
                    || params["modifiers"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|m| matches!(m.as_str(), Some("shift" | "alt"))));
                let x = params["x"].as_f64().unwrap_or(0.0);
                let y = params["y"].as_f64().unwrap_or(0.0);
                tab.queue_read_page(
                    json!({ "x": x, "y": y }),
                    json!("pick"),
                    Value::Null,
                    Value::Null,
                    move |res| match res {
                        Ok(mut v) => {
                            if v.is_object() {
                                v["kind"] = json!("pick");
                                v["url"] = json!(url);
                                v["viewport"] = json!({"width": vp_w, "height": vp_h});
                                v["additive"] = json!(additive);
                                w.send_json(&json!({
                                    "op": "event",
                                    "session": sess,
                                    "event": "selection",
                                    "data": v,
                                }));
                            }
                            reply_ok(&w, req_id, v);
                        }
                        Err(e) => reply_err(&w, req_id, e),
                    },
                )
            })
            .flatten();
            dispatch_cdp(session, pkt);
        }
        "screenshot" => {
            // Design mode sends rect. Keep accepting clip from older callers.
            let clip = params.get("rect").or_else(|| params.get("clip")).cloned().unwrap_or(Value::Null);
            let key = rect_key(&clip);
            let packet = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                let key = key?;
                if !tab.inspecting || !tab.visible || params["rememberRegion"] == false || tab.main.browser.is_null() {
                    return None;
                }
                let sess = session.to_owned();
                let url = tab.url.clone();
                let writer = writer.clone();
                let clip = clip.clone();
                tab.queue_read_page(Value::Null, json!("scroll"), Value::Null, Value::Null, move |res| {
                    with_host(|host| {
                        if let Some(tab) = host.tabs.get_mut(&sess)
                            && tab.url == url && let Ok(origin) = res
                            && origin["scale"].is_number()
                        {
                            tab.region_evidence.insert(key, origin);
                        }
                    });
                    reply_ok(&writer, req_id, json!({ "clip": clip }));
                })
            }).flatten();
            if packet.is_some() {
                dispatch_cdp(session, packet);
            } else {
                reply_ok(&writer, req_id, json!({ "clip": clip }));
            }
        }
        "console" => {
            with_host(|host| {
                if let Some(tab) = host.tabs.get(session) {
                    let limit = params["limit"].as_u64().unwrap_or(50) as usize;
                    let items: Vec<Value> = tab
                        .console
                        .iter()
                        .rev()
                        .take(limit)
                        .cloned()
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect();
                    reply_ok(&host.writer, req_id, json!({ "entries": items }));
                }
            });
        }
        "network" => {
            with_host(|host| {
                if let Some(tab) = host.tabs.get(session) {
                    let limit = params["limit"].as_u64().unwrap_or(50) as usize;
                    let items: Vec<Value> = tab
                        .network
                        .iter()
                        .rev()
                        .take(limit)
                        .cloned()
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .collect();
                    reply_ok(&host.writer, req_id, json!({ "entries": items }));
                }
            });
        }
        "emulation" => {
            let pkts = with_host(|host| {
                let mut out = Vec::new();
                if let Some(tab) = host.tabs.get_mut(session) {
                    tab.emulation = params.clone();
                    let enabled = params["enabled"] == true;
                    if enabled
                        && let (Some(ew), Some(eh)) = (
                            params["width"].as_u64(),
                            params["height"].as_u64(),
                        )
                    {
                        let dpr = params["dpr"].as_f64().unwrap_or(tab.main.scale as f64);
                        let mobile = params["mobile"] == true;
                        out.push(tab.queue_cdp(
                            "Emulation.setDeviceMetricsOverride",
                            json!({
                                "width": ew,
                                "height": eh,
                                "deviceScaleFactor": dpr,
                                "mobile": mobile,
                            }),
                            None,
                        ));
                        out.push(tab.queue_cdp(
                            "Emulation.setTouchEmulationEnabled",
                            json!({ "enabled": params["touch"] == true }),
                            None,
                        ));
                    } else {
                        out.push(tab.queue_cdp("Emulation.clearDeviceMetricsOverride", json!({}), None));
                        out.push(tab.queue_cdp(
                            "Emulation.setTouchEmulationEnabled",
                            json!({ "enabled": false }),
                            None,
                        ));
                    }
                    reply_ok(&host.writer, req_id, json!({ "ok": true }));
                }
                out
            })
            .unwrap_or_default();
            for pkt in pkts {
                dispatch_cdp(session, pkt);
            }
        }
        "appearance" => {
            let pkt = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                let url = tab.url.clone();
                tab.queue_scheme(&url)
            })
            .flatten();
            dispatch_cdp(session, pkt);
            reply_ok(&writer, req_id, json!({ "scheme": params["scheme"] }));
        }
        "clipboard" | "devtoolsClipboard" => {
            let action = params["action"].as_str().unwrap_or("copy").to_owned();
            let dock = method == "devtoolsClipboard";
            if action == "selectAll" {
                if !dock {
                    let w = writer.clone();
                    let pkt = with_host(|host| {
                        host.tabs.get_mut(session)?.queue_eval_js(
                            SELECT_ALL_JS.to_owned(),
                            move |_| reply_ok(&w, req_id, json!({ "ok": true })),
                        )
                    })
                    .flatten();
                    if pkt.is_some() {
                        dispatch_cdp(session, pkt);
                    } else {
                        reply_ok(&writer, req_id, json!({ "ok": false }));
                    }
                } else {
                    let b = with_host(|host| take_browser_ref(host, session, true))
                        .unwrap_or(ptr::null_mut());
                    if !b.is_null() {
                        dispatch_key_to_browser(
                            b,
                            &json!({ "kind": "down", "key": "a", "modifiers": ["control"] }),
                        );
                        dispatch_key_to_browser(
                            b,
                            &json!({ "kind": "up", "key": "a", "modifiers": ["control"] }),
                        );
                        unsafe { cef_release(b) };
                    }
                    reply_ok(&writer, req_id, json!({ "ok": true }));
                }
            } else if action == "paste" {
                let txt = params["text"].as_str().unwrap_or("");
                dispatch_text_to_session(session, dock, txt);
                reply_ok(&writer, req_id, json!({ "ok": true }));
            } else if dock {
                let b = with_host(|host| take_browser_ref(host, session, true)).unwrap_or(ptr::null_mut());
                if !b.is_null() {
                    let f = unsafe { browser_get_main_frame(b) };
                    if !f.is_null() {
                        unsafe {
                            if action == "cut" {
                                frame_cut(f);
                            } else {
                                frame_copy(f);
                            }
                            cef_release(f);
                        }
                    }
                    unsafe { cef_release(b) };
                }
                reply_ok(&writer, req_id, json!({ "text": "" }));
            } else {
                let w = writer.clone();
                let is_cut = action == "cut";
                let pkt = with_host(|host| {
                    let tab = host.tabs.get_mut(session)?;
                    let js = if is_cut {
                        "(() => { const a = document.activeElement; let t = ''; if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) { const s = a.selectionStart ?? 0, e = a.selectionEnd ?? 0; t = a.value.slice(s, e); if (t) { a.setRangeText('', s, e, 'start'); a.dispatchEvent(new Event('input', {bubbles: true})); } } else { t = String(window.getSelection?.() ?? ''); if (t) document.execCommand('cut'); } return { text: t }; })()"
                    } else {
                        "(() => { const a = document.activeElement; let t = ''; if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA')) { t = a.value.slice(a.selectionStart ?? 0, a.selectionEnd ?? 0); } else { t = String(window.getSelection?.() ?? ''); } return { text: t }; })()"
                    };
                    tab.queue_eval_js(js.to_owned(), move |res| match res {
                        Ok(v) => reply_ok(&w, req_id, v),
                        Err(_) => reply_ok(&w, req_id, json!({ "text": "" })),
                    })
                })
                .flatten();
                dispatch_cdp(session, pkt);
            }
        }
        "devtoolsOpen" | "devtoolsInspect" => {
            let pt = if method == "devtoolsInspect" {
                CefPoint {
                    x: params["x"].as_f64().unwrap_or(0.0).round() as c_int,
                    y: params["y"].as_f64().unwrap_or(0.0).round() as c_int,
                }
            } else {
                CefPoint::default()
            };
            let info = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                if let Some(dw) = params["width"].as_u64() {
                    tab.dock.width = dw.max(1) as u32;
                }
                if let Some(dh) = params["height"].as_u64() {
                    tab.dock.height = dh.max(1) as u32;
                }
                if let Some(ds) = params["scale"].as_f64() {
                    tab.dock.scale = ds.clamp(0.5, 4.0) as f32;
                }
                *tab.dock.geom.lock().unwrap() = (tab.dock.width, tab.dock.height, tab.dock.scale);
                tab.dock_open = true;
                let geom = tab.dock.geom.clone();
                let b = take_browser_ref(host, session, false);
                Some((b, geom))
            })
            .flatten();
            if let Some((b, geom)) = info {
                if !b.is_null() {
                    let h = unsafe { browser_get_host(b) };
                    if !h.is_null() {
                        let win_info = CefWindowInfo::new_windowless();
                        let settings = CefBrowserSettings::new(60, OPAQUE_BG);
                        let dock_client = create_client(session.to_owned(), true, geom);
                        unsafe {
                            host_show_dev_tools(
                                h,
                                &win_info,
                                dock_client as *mut c_void,
                                &settings,
                                &pt,
                            );
                            cef_release(h);
                        }
                    }
                    unsafe { cef_release(b) };
                }
                reply_ok(&writer, req_id, json!({ "open": true }));
            }
        }
        "devtoolsClose" => {
            let b = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                tab.dock_open = false;
                Some(take_browser_ref(host, session, false))
            })
            .flatten();
            if let Some(b) = b {
                if !b.is_null() {
                    let h = unsafe { browser_get_host(b) };
                    if !h.is_null() {
                        unsafe {
                            host_close_dev_tools(h);
                            cef_release(h);
                        }
                    }
                    unsafe { cef_release(b) };
                }
                reply_ok(&writer, req_id, json!({ "open": false }));
            }
        }
        "clearData" => {
            let site = params["data"] != "cache";
            let first = if site { "Network.clearBrowserCookies" } else { "Network.clearBrowserCache" };
            let mut calls = vec![(first, json!({}))];
            if site {
                // CDP clears storage one origin at a time and can't list them: clear the open pages'.
                let mut origins = with_host(|host| host.tabs.values().filter_map(|t| web_origin(&t.url)).collect::<Vec<_>>())
                    .unwrap_or_default();
                origins.sort();
                origins.dedup();
                calls.extend(origins.into_iter().map(|origin| {
                    ("Storage.clearDataForOrigin", json!({ "origin": origin, "storageTypes": "all" }))
                }));
            }
            let left = Rc::new(RefCell::new((calls.len(), None::<String>)));
            let packets = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                Some(calls.into_iter().map(|(method, params)| {
                    let (writer, left) = (writer.clone(), left.clone());
                    tab.queue_cdp(method, params, Some(Box::new(move |result: Result<Value, String>| {
                        let mut state = left.borrow_mut();
                        state.0 -= 1;
                        if let Err(error) = result {
                            state.1.get_or_insert(error);
                        }
                        if state.0 == 0 {
                            match state.1.take() {
                                Some(error) => reply_err(&writer, req_id, error),
                                None => reply_ok(&writer, req_id, json!({ "ok": true, "openPagesOnly": site })),
                            }
                        }
                    })))
                }).collect::<Vec<_>>())
            })
            .flatten();
            let Some(packets) = packets else {
                return reply_err(&writer, req_id, "the browser preview closed");
            };
            for packet in packets {
                dispatch_cdp(session, packet);
            }
        }
        "pointer" | "key" | "text" | "devtoolsPointer" | "devtoolsKey" | "devtoolsText" => {
            handle_host_fire(session, method, params);
            reply_ok(&writer, req_id, json!({ "ok": true }));
        }
        "adopt" => {
            reply_ok(&writer, req_id, json!({ "ok": true }));
        }
        _ => reply_err(&writer, req_id, format!("unsupported CEF method {method:?}")),
    }
}

fn handle_host_command(msg: Value) {
    match msg["op"].as_str() {
        Some("req") => {
            let id = msg["id"].as_u64().unwrap_or(0);
            let session = msg["session"].as_str().unwrap_or("").to_owned();
            let method = msg["method"].as_str().unwrap_or("").to_owned();
            let params = msg["params"].clone();
            handle_host_request(id, &session, &method, params);
        }
        Some("fire") => {
            let session = msg["session"].as_str().unwrap_or("");
            let method = msg["method"].as_str().unwrap_or("");
            handle_host_fire(session, method, msg["params"].clone());
        }
        Some("layout") => {
            let session = msg["session"].as_str().unwrap_or("");
            let dock = msg["dock"].as_bool().unwrap_or(false);
            let sid = msg["surfaceId"].as_u64().unwrap_or(0);
            let w = msg["width"].as_u64().unwrap_or(1000).max(1) as u32;
            let h = msg["height"].as_u64().unwrap_or(700).max(1) as u32;
            let s = msg["scale"].as_f64().unwrap_or(1.0).clamp(0.5, 4.0) as f32;
            let notify = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                let surf = if dock { &mut tab.dock } else { &mut tab.main };
                if sid != 0 {
                    surf.surface_id = sid;
                }
                let scale_changed = (surf.scale - s).abs() > 0.001;
                let size_changed = surf.width != w || surf.height != h;
                surf.width = w;
                surf.height = h;
                surf.scale = s;
                *surf.geom.lock().unwrap() = (w, h, s);
                if !surf.browser.is_null() && (scale_changed || size_changed) {
                    unsafe { cef_add_ref(surf.browser) };
                    Some((surf.browser, scale_changed))
                } else {
                    None
                }
            })
            .flatten();
            if let Some((b, scale_changed)) = notify {
                let bh = unsafe { browser_get_host(b) };
                if !bh.is_null() {
                    unsafe {
                        if scale_changed {
                            host_notify_screen_info_changed(bh);
                        }
                        host_was_resized(bh);
                        host_invalidate(bh, PET_VIEW);
                        cef_release(bh);
                    }
                }
                unsafe { cef_release(b) };
            }
        }
        Some("vis") => {
            let session = msg["session"].as_str().unwrap_or("");
            let visible = msg["visible"].as_bool().unwrap_or(true);
            let b = with_host(|host| {
                let tab = host.tabs.get_mut(session)?;
                if !visible {
                    tab.inspector.reset();
                    tab.annotations.clear();
                    tab.passing = false;
                }
                tab.visible = visible;
                Some(take_browser_ref(host, session, false))
            })
            .flatten()
            .unwrap_or(ptr::null_mut());
            if !b.is_null() {
                let bh = unsafe { browser_get_host(b) };
                if !bh.is_null() {
                    unsafe {
                        host_was_hidden(bh, !visible);
                        if visible {
                            host_invalidate(bh, PET_VIEW);
                        } else {
                            host_set_focus(bh, false);
                        }
                        cef_release(bh);
                    }
                }
                unsafe { cef_release(b) };
            }
        }
        Some("close") => {
            let session = msg["session"].as_str().unwrap_or("");
            let browsers = with_host(|host| {
                let mut v = Vec::new();
                for dock in [true, false] {
                    let b = take_browser_ref(host, session, dock);
                    if !b.is_null() {
                        v.push(b);
                    }
                }
                v
            })
            .unwrap_or_default();
            for b in browsers {
                let bh = unsafe { browser_get_host(b) };
                if !bh.is_null() {
                    unsafe {
                        host_close_browser(bh, true);
                        cef_release(bh);
                    }
                }
                unsafe { cef_release(b) };
            }
        }
        Some("shutdown") => {
            let (browsers, quit_lib) = with_host(|host| {
                host.shutting_down = true;
                let mut v = Vec::new();
                for tab in host.tabs.values() {
                    for b in [tab.dock.browser, tab.main.browser] {
                        if !b.is_null() {
                            unsafe { cef_add_ref(b) };
                            v.push(b);
                        }
                    }
                }
                let quit = if v.is_empty() { Some(host.lib) } else { None };
                (v, quit)
            })
            .unwrap_or((Vec::new(), None));
            for b in browsers {
                let bh = unsafe { browser_get_host(b) };
                if !bh.is_null() {
                    unsafe {
                        host_close_browser(bh, true);
                        cef_release(bh);
                    }
                }
                unsafe { cef_release(b) };
            }
            if let Some(lib) = quit_lib {
                unsafe { (lib.quit_message_loop)() };
            }
        }
        _ => {}
    }
}

fn parse_flag_value(args: &[String], flag: &str) -> Option<String> {
    args.windows(2)
        .find(|w| w[0] == flag)
        .map(|w| w[1].clone())
}

fn send_fatal_ipc(ipc_fd: c_int, error: &str) {
    if let Ok(bytes) = serde_json::to_vec(&json!({ "op": "fatal", "error": error })) {
        let _ = send_frame(ipc_fd, TAG_JSON, &bytes, None);
    }
}

fn run_cef_browser_host(args: &[String]) -> i32 {
    let Some(cef_dir) = parse_flag_value(args, "--cef-dir").map(PathBuf::from) else {
        eprintln!("kavex --cef-helper: missing --cef-dir");
        return 2;
    };
    let Some(profile_dir) = parse_flag_value(args, "--profile").map(PathBuf::from) else {
        eprintln!("kavex --cef-helper: missing --profile");
        return 2;
    };
    let Some(ipc_fd) = parse_flag_value(args, "--ipc-fd").and_then(|s| s.parse::<c_int>().ok())
    else {
        eprintln!("kavex --cef-helper: missing --ipc-fd");
        return 2;
    };

    let lib: &'static CefLib = match CefLib::load(&cef_dir) {
        Ok(l) => Box::leak(Box::new(l)),
        Err(err) => {
            eprintln!("kavex --cef-helper: {err}");
            send_fatal_ipc(ipc_fd, &format!("Native browser unavailable: failed to load CEF runtime ({err})"));
            return 1;
        }
    };

    // Strip Kavex helper flags before handing argv to CEF.
    let cef_args = vec![args[0].clone()];
    let mut owned = OwnedArgv::from_args(&cef_args);
    let main_args = owned.as_main_args();

    let mut settings = CefSettings::new();
    settings.set_no_sandbox(true);
    settings.set_windowless_rendering_enabled(true);
    settings.set_multi_threaded_message_loop(false);
    settings.set_external_message_pump(false);
    settings.set_disable_signal_handlers(true);
    settings.set_log_severity(LOGSEVERITY_ERROR);
    settings.set_background_color(OPAQUE_BG);

    let exe_str = std::env::current_exe()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|_| args[0].clone());
    let res_dir = if cef_dir.join("locales").is_dir() {
        cef_dir.clone()
    } else if let Some(parent) = cef_dir.parent()
        && parent.join("Resources").is_dir()
    {
        parent.join("Resources")
    } else {
        cef_dir.clone()
    };
    let mut subproc = lib.to_cef_string(&exe_str);
    let mut root_cache = lib.to_cef_string(&profile_dir.to_string_lossy());
    let mut cache = lib.to_cef_string(&profile_dir.join("default").to_string_lossy());
    let mut resources = lib.to_cef_string(&res_dir.to_string_lossy());
    let mut locales = lib.to_cef_string(&res_dir.join("locales").to_string_lossy());
    settings.set_browser_subprocess_path(subproc);
    settings.set_root_cache_path(root_cache);
    settings.set_cache_path(cache);
    settings.set_resources_dir_path(resources);
    settings.set_locales_dir_path(locales);

    let app = create_cef_app(lib);
    let init_ok =
        unsafe { (lib.initialize)(&main_args, &settings, app as *mut c_void, ptr::null_mut()) };
    lib.clear_cef_string(&mut subproc);
    lib.clear_cef_string(&mut root_cache);
    lib.clear_cef_string(&mut cache);
    lib.clear_cef_string(&mut resources);
    lib.clear_cef_string(&mut locales);
    if init_ok == 0 {
        eprintln!("kavex --cef-helper: cef_initialize failed");
        send_fatal_ipc(
            ipc_fd,
            "Native browser unavailable: CEF failed to initialize on this display or system.",
        );
        return 1;
    }

    let writer = Arc::new(HostWrite {
        fd: ipc_fd,
        lock: Mutex::new(()),
    });
    HOST.with(|cell| {
        *cell.borrow_mut() = Some(HostState {
            lib,
            writer: writer.clone(),
            tabs: HashMap::new(),
            shutting_down: false,
        });
    });

    // Dedicated IPC reader wakes CEF's UI loop immediately via cef_post_task(TID_UI).
    std::thread::Builder::new()
        .name("kavex-cef-host-ipc".into())
        .spawn(move || {
            loop {
                match recv_frame(ipc_fd) {
                    Ok((TAG_JSON, payload, opt_fd)) => {
                        if let Some(f) = opt_fd {
                            unsafe { close(f) };
                        }
                        if let Ok(msg) = serde_json::from_slice::<Value>(&payload) {
                            let is_shutdown = msg["op"].as_str() == Some("shutdown");
                            post_ui_task(lib, move || handle_host_command(msg));
                            if is_shutdown {
                                break;
                            }
                        }
                    }
                    Ok((_, _, opt_fd)) => {
                        if let Some(f) = opt_fd {
                            unsafe { close(f) };
                        }
                    }
                    Err(_) => {
                        post_ui_task(lib, || handle_host_command(json!({"op": "shutdown"})));
                        break;
                    }
                }
            }
        })
        .ok();

    unsafe {
        (lib.run_message_loop)();
    }

    // Release all CEF references before cef_shutdown().
    HOST.with(|cell| {
        if let Some(mut host) = cell.borrow_mut().take() {
            for (_, tab) in host.tabs.drain() {
                unsafe {
                    cef_release(tab.devtools_reg);
                    cef_release(tab.dock.browser);
                    cef_release(tab.main.browser);
                }
            }
        }
    });
    unsafe {
        (lib.shutdown)();
        close(ipc_fd);
    }
    0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clearing_site_data_reaches_the_origins_of_open_web_pages_only() {
        assert_eq!(web_origin("HTTP://user@LocalHost:5173/a?b#c").as_deref(), Some("http://localhost:5173"));
        assert_eq!(web_origin("https://example.com").as_deref(), Some("https://example.com"));
        for other in ["about:blank", "data:text/html,x", "chrome-error://chromewebdata/", "file:///tmp/a.html"] {
            assert_eq!(web_origin(other), None, "{other}");
        }
    }

    #[test]
    fn native_menu_pixels_are_scaled_and_clipped_to_the_view() {
        let mut popup = Popup {
            origin: (-1, 1),
            width: 4,
            height: 2,
            pixels: (1..=8).flat_map(|i| [i; 4]).collect(),
        };
        let mut page = [0; 4 * 3 * 4];
        let r = popup.blit(&mut page, 4, 3, 2.).unwrap();
        assert_eq!((r.x, r.y, r.width, r.height), (0, 2, 2, 1));
        assert_eq!(&page[32..40], &[3, 3, 3, 3, 4, 4, 4, 4]);
        assert_eq!(&page[..32], &[0; 32]);
        popup.origin = (2, -1);
        let r = popup.blit(&mut page, 4, 3, 1.).unwrap();
        assert_eq!((r.x, r.y, r.width, r.height), (2, 0, 2, 1));
        assert_eq!(&page[8..16], &[5, 5, 5, 5, 6, 6, 6, 6]);
        popup.origin = (4, 1);
        assert!(popup.blit(&mut page, 4, 3, 1.).is_none());
        assert!(Popup::default().blit(&mut page, 4, 3, 1.).is_none());
    }

    #[test]
    fn inspector_keeps_walks_and_clicks_in_order_but_collapses_mouse_motion() {
        let mut input = InspectorInput::default();
        for x in 1..100 {
            input.hover(x as f64, 2.);
        }
        assert_eq!(input.pending.len(), 1);
        assert_eq!(input.pending[0].at, (99., 2.));
        input.key(&json!({"kind":"down","key":"up"}));
        input.key(&json!({"kind":"up","key":"up"}));
        input.key(&json!({"kind":"down","key":"enter","modifiers":["shift"]}));
        input.hover(100., 2.);
        assert_eq!(input.pending[1].direction, Some("up"));
        assert_eq!(input.pending[2].action, "pick-current");
        assert_eq!(input.pending[2].modifiers["shift"], true);
        let epoch = input.epoch;
        input.key(&json!({"kind":"down","key":"up"}));
        input.leave();
        assert_ne!(input.epoch, epoch);
        assert!(input.pointer.point.is_none());
        assert_eq!(input.pending.len(), 3);
        assert!(!input.accepts(&input.pending[0]));
        assert!(!input.accepts(&input.pending[1]));
        let pick = input.pending.pop_back().unwrap();
        assert!(input.accepts(&pick));
        input.hover(101., 2.);
        assert!(input.accepts(input.pending.back().unwrap()));
        input.reset();
        assert!(!input.accepts(&pick), "reloading the same URL must invalidate an old pick");
        input.key(&json!({"kind":"down","key":"enter"}));
        assert!(input.pending.is_empty());
    }

    #[test]
    fn ipc_framing_and_memfd_shm_round_trip() {
        let mut fds = [-1 as c_int; 2];
        assert_eq!(unsafe { socketpair(AF_UNIX, SOCK_STREAM, 0, fds.as_mut_ptr()) }, 0);
        let shm_w = ShmMapping::create_rw("kavex-test-shm", 8, 4).expect("create memfd shm");
        let w_fd = shm_w.fd;
        let mut shm_w = shm_w;
        shm_w.slot_mut(0)[0..4].copy_from_slice(&[0x11, 0x22, 0x33, 0xFF]);
        shm_w.slot_mut(1)[0..4].copy_from_slice(&[0xAA, 0xBB, 0xCC, 0xFF]);

        let mut payload = [0u8; 24];
        payload[0..8].copy_from_slice(&42u64.to_le_bytes());
        payload[8..12].copy_from_slice(&8u32.to_le_bytes());
        payload[12..16].copy_from_slice(&4u32.to_le_bytes());
        payload[16..24].copy_from_slice(&(shm_w.len as u64).to_le_bytes());
        send_frame(fds[0], TAG_SHM_FD, &payload, Some(w_fd)).expect("send shm fd");
        send_frame(fds[0], TAG_JSON, br#"{"op":"ping"}"#, None).expect("send json");

        let (tag1, p1, rfd) = recv_frame(fds[1]).expect("recv shm fd");
        assert_eq!(tag1, TAG_SHM_FD);
        assert_eq!(p1, payload);
        let shm_r = ShmMapping::map_ro(rfd.expect("scm_rights fd"), shm_w.len, 8, 4)
            .expect("map ro shm");
        assert_eq!(&shm_r.slot_ref(0)[0..4], &[0x11, 0x22, 0x33, 0xFF]);
        assert_eq!(&shm_r.slot_ref(1)[0..4], &[0xAA, 0xBB, 0xCC, 0xFF]);

        let (tag2, p2, rfd2) = recv_frame(fds[1]).expect("recv json");
        assert_eq!(tag2, TAG_JSON);
        assert!(rfd2.is_none());
        assert_eq!(p2, br#"{"op":"ping"}"#);

        unsafe {
            close(fds[0]);
            close(fds[1]);
        }
    }

    /// Live end-to-end verification against staged CEF 156 (`KAVEX_CEF_DIR`).
    /// Run with: `KAVEX_CEF_DIR=/path/to/cef cargo test --bin kavex live_cef_156_osr -- --ignored --nocapture`
    #[test]
    #[ignore]
    fn live_cef_156_osr_and_60fps_streaming() {
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::time::Instant;

        assert!(is_enabled(), "KAVEX_CEF_DIR must point to a valid CEF 156 directory");
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind fixture server");
        let port = listener.local_addr().unwrap().port();

        let fixture_html = concat!(
            "<!doctype html><meta charset='utf-8'><title>Kavex Linux CEF Smoke</title>",
            "<style>html,body{margin:0;background:rgb(229,29,159);width:100%;height:100%;}",
            "button{position:absolute;left:16px;top:16px;width:128px;height:64px;border:0;background:rgb(19,221,153);color:#000;}</style>",
            "<button id='smoke-button'>Pick this smoke button</button>"
        );
        let anim_html = concat!(
            "<!doctype html><meta charset='utf-8'><title>CEF 60FPS Bench</title>",
            "<style>html,body{margin:0;background:#101218;overflow:hidden}</style>",
            "<canvas id='c' width='800' height='600'></canvas><script>",
            "const ctx=document.getElementById('c').getContext('2d');let f=0;",
            "function step(){f++;ctx.fillStyle='#101218';ctx.fillRect(0,0,800,600);",
            "ctx.fillStyle='hsl('+(f*6%360)+',85%,60%)';ctx.fillRect((f*11)%700,120,100,100);",
            "requestAnimationFrame(step);}requestAnimationFrame(step);</script>"
        );

        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let mut stream = stream;
                let mut buf = [0u8; 2048];
                let n = stream.read(&mut buf).unwrap_or(0);
                let req = String::from_utf8_lossy(&buf[..n]);
                let body = if req.contains("GET /anim") {
                    anim_html
                } else {
                    fixture_html
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let session = super::super::get(1, "cef-smoke").expect("create session");
        session.shown.store(true, Relaxed);
        *session.viewport.lock().unwrap() = Some(Viewport {
            width: 800,
            height: 600,
            scale: 1.0,
        });
        sync_surface_layout(
            &session.key,
            false,
            Viewport {
                width: 800,
                height: 600,
                scale: 1.0,
            },
            1.0,
        );

        let url = format!("http://127.0.0.1:{port}/fixture");
        let nav = futures_block(request(session.clone(), "navigate", json!({ "url": url })))
            .expect("navigate fixture");
        eprintln!("CEF navigate reply: {nav}");
        assert_eq!(nav["title"].as_str(), Some("Kavex Linux CEF Smoke"));

        // Wait up to 5s for CEF OSR on_paint to stream BGRA pixels via memfd.
        let sid = lookup_surface_id(&session.key, false).expect("surface id");
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut painted = false;
        while Instant::now() < deadline {
            if let Some((w, h, bgra)) = native_surface::snapshot_surface_bgra(sid) {
                let mut pink = 0usize;
                let mut green = 0usize;
                for px in bgra.chunks_exact(4) {
                    let (b, g, r) = (px[0] as i32, px[1] as i32, px[2] as i32);
                    if (r - 229).abs() <= 12 && (g - 29).abs() <= 12 && (b - 159).abs() <= 12 {
                        pink += 1;
                    }
                    if (r - 19).abs() <= 12 && (g - 221).abs() <= 12 && (b - 153).abs() <= 12 {
                        green += 1;
                    }
                }
                if pink > 5000 && green > 1000 {
                    eprintln!("CEF OSR memfd BGRA verified: {w}x{h} (pink={pink}, green={green})");
                    painted = true;
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(painted, "CEF OSR did not stream expected fixture BGRA pixels");

        // Verify snapshot & pick + zero-flash BGRA evidence PNG cropping.
        let snap = futures_block(request(session.clone(), "snapshot", json!({})))
            .expect("snapshot");
        assert_eq!(snap["title"].as_str(), Some("Kavex Linux CEF Smoke"));
        let btn = snap["elements"]
            .as_array()
            .and_then(|a| a.iter().find(|e| e["selector"] == "#smoke-button"))
            .expect("#smoke-button in snapshot");
        assert_eq!(btn["text"].as_str(), Some("Pick this smoke button"));

        let _ = futures_block(request(session.clone(), "inspect", json!({ "enabled": true })))
            .expect("inspect on");
        let picked = futures_block(request(session.clone(), "pick", json!({ "x": 64, "y": 40 })))
            .expect("pick #smoke-button");
        assert_eq!(picked["element"]["selector"].as_str(), Some("#smoke-button"));
        assert_eq!(picked["screenshot"]["width"].as_u64(), Some(128));
        assert_eq!(picked["screenshot"]["height"].as_u64(), Some(64));
        let shot_path = picked["screenshot"]["path"].as_str().expect("evidence path");
        let png_bytes = std::fs::read(shot_path).expect("read evidence png");
        let img = image::load_from_memory(&png_bytes).expect("decode evidence png").to_rgba8();
        assert_eq!((img.width(), img.height()), (128, 64));
        let green_crop = img
            .pixels()
            .filter(|p| {
                (p[0] as i32 - 19).abs() <= 12
                    && (p[1] as i32 - 221).abs() <= 12
                    && (p[2] as i32 - 153).abs() <= 12
            })
            .count();
        assert!(green_crop > 4000, "cropped pick PNG not green: {green_crop}");
        eprintln!("CEF pick + zero-flash BGRA crop verified: 128x64 (green={green_crop})");

        // Benchmark live OSR streaming FPS over 2 seconds on animated canvas!
        let anim_url = format!("http://127.0.0.1:{port}/anim");
        let _ = futures_block(request(session.clone(), "navigate", json!({ "url": anim_url })))
            .expect("navigate anim");
        let start = Instant::now();
        let mut frames = 0u32;
        while start.elapsed() < Duration::from_secs(2) {
            if session.frames.1.try_recv().is_ok() {
                frames += 1;
            } else {
                std::thread::sleep(Duration::from_millis(2));
            }
        }
        let fps = frames as f64 / start.elapsed().as_secs_f64();
        eprintln!("CEF live Linux OSR memfd streaming: {frames} frames in 2.0s ({fps:.1} FPS)");
        assert!(frames >= 20, "expected animated OSR frames, got {frames}");

        close_session(&session.key);
        shutdown();
    }

    fn futures_block<F: std::future::Future>(fut: F) -> F::Output {
        use std::task::{Context, Poll, RawWaker, RawWakerVTable, Waker};
        fn clone_waker(_: *const ()) -> RawWaker {
            RawWaker::new(ptr::null(), &VTABLE)
        }
        fn noop(_: *const ()) {}
        static VTABLE: RawWakerVTable = RawWakerVTable::new(clone_waker, noop, noop, noop);
        let waker = unsafe { Waker::from_raw(RawWaker::new(ptr::null(), &VTABLE)) };
        let mut cx = Context::from_waker(&waker);
        let mut fut = std::pin::pin!(fut);
        loop {
            match fut.as_mut().poll(&mut cx) {
                Poll::Ready(v) => return v,
                Poll::Pending => std::thread::sleep(Duration::from_millis(2)),
            }
        }
    }
}
