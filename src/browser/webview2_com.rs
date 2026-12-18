//! Minimal, zero-dependency COM bindings for Microsoft Edge WebView2
//! (`ICoreWebView2CompositionController`) loaded dynamically from the installed
//! Evergreen WebView2 Runtime (`EmbeddedBrowserWebView.dll`).
//!
//! Every IID and vtable slot matches the official `Microsoft.Web.WebView2.Core`
//! COM ABI (including full C++ interface inheritance chains).

#![allow(dead_code)]

use std::ffi::c_void;
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::OnceLock;
use std::sync::atomic::{AtomicU32, Ordering};

pub(crate) type HResult = i32;

pub(crate) const S_OK: HResult = 0;
const E_NOINTERFACE: HResult = 0x8000_4002_u32 as i32;
const E_POINTER: HResult = 0x8000_4003_u32 as i32;

// COREWEBVIEW2_MOUSE_EVENT_KIND
pub(crate) const MOUSE_MOVE: i32 = 512;
pub(crate) const MOUSE_LEFT_DOWN: i32 = 513;
pub(crate) const MOUSE_LEFT_UP: i32 = 514;
pub(crate) const MOUSE_LEFT_DOUBLE_CLICK: i32 = 515;
pub(crate) const MOUSE_RIGHT_DOWN: i32 = 516;
pub(crate) const MOUSE_RIGHT_UP: i32 = 517;
pub(crate) const MOUSE_RIGHT_DOUBLE_CLICK: i32 = 518;
pub(crate) const MOUSE_MIDDLE_DOWN: i32 = 519;
pub(crate) const MOUSE_MIDDLE_UP: i32 = 520;
pub(crate) const MOUSE_MIDDLE_DOUBLE_CLICK: i32 = 521;
pub(crate) const MOUSE_WHEEL: i32 = 522;
pub(crate) const MOUSE_HORIZONTAL_WHEEL: i32 = 526;
pub(crate) const MOUSE_LEAVE: i32 = 675;

// COREWEBVIEW2_MOUSE_EVENT_VIRTUAL_KEYS
pub(crate) const VK_NONE: u32 = 0;
pub(crate) const VK_LEFT_BUTTON: u32 = 1;
pub(crate) const VK_RIGHT_BUTTON: u32 = 2;
pub(crate) const VK_SHIFT: u32 = 4;
pub(crate) const VK_CONTROL: u32 = 8;
pub(crate) const VK_MIDDLE_BUTTON: u32 = 16;

// COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT
pub(crate) const CAPTURE_FORMAT_PNG: i32 = 0;

// COREWEBVIEW2_MOVE_FOCUS_REASON
pub(crate) const MOVE_FOCUS_PROGRAMMATIC: i32 = 0;

// COREWEBVIEW2_KEY_EVENT_KIND
pub(crate) const KEY_EVENT_KEY_DOWN: i32 = 0;
pub(crate) const KEY_EVENT_KEY_UP: i32 = 1;
pub(crate) const KEY_EVENT_SYSTEM_KEY_DOWN: i32 = 2;
pub(crate) const KEY_EVENT_SYSTEM_KEY_UP: i32 = 3;

// COREWEBVIEW2_BOUNDS_MODE
pub(crate) const BOUNDS_MODE_USE_RAW_PIXELS: i32 = 0;
pub(crate) const BOUNDS_MODE_USE_RASTERIZATION_SCALE: i32 = 1;

#[repr(C)]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) struct Guid {
    pub data1: u32,
    pub data2: u16,
    pub data3: u16,
    pub data4: [u8; 8],
}

impl Guid {
    pub(crate) const fn from_u128(v: u128) -> Self {
        let bytes = v.to_be_bytes();
        Self {
            data1: u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]),
            data2: u16::from_be_bytes([bytes[4], bytes[5]]),
            data3: u16::from_be_bytes([bytes[6], bytes[7]]),
            data4: [
                bytes[8], bytes[9], bytes[10], bytes[11], bytes[12], bytes[13], bytes[14],
                bytes[15],
            ],
        }
    }
}

const IID_IUNKNOWN: Guid = Guid::from_u128(0x00000000_0000_0000_c000_000000000046);
const IID_ENVIRONMENT3: Guid = Guid::from_u128(0x80a22ae3_be7c_4ce2_afe1_5a50056cdeeb);
const IID_CONTROLLER: Guid = Guid::from_u128(0x4d00c0d1_9434_4eb6_8078_8697a560334f);
const IID_CONTROLLER2: Guid = Guid::from_u128(0xc979903e_d4ca_4228_92eb_47ee3fa96eab);
const IID_CONTROLLER3: Guid = Guid::from_u128(0xf9614724_5d2b_41dc_aef7_73d62b51543b);
const IID_WEBVIEW2_2: Guid = Guid::from_u128(0x9e8f0cf8_e670_4b5e_b2bc_73e061e3184c);
const IID_WEBVIEW2_4: Guid = Guid::from_u128(0x20d02d59_6df2_42dc_bd06_f98a694b1302);
const IID_WEBVIEW2_11: Guid = Guid::from_u128(0x0be78e56_c193_4051_b943_23b460c08bdb);
const IID_WEBVIEW2_13: Guid = Guid::from_u128(0xf75f09a8_667e_4983_88d6_c8773f315e84);
const IID_PROFILE2: Guid = Guid::from_u128(0xfa740d4b_5eae_4344_a8ad_74be31925397);
const IID_DEVTOOLS_EVENT_ARGS2: Guid = Guid::from_u128(0x2dc4959d_1494_4393_95ba_bea4cb9ebd1b);

const IID_CREATE_ENV_COMPLETED: Guid = Guid::from_u128(0x4e8a3389_c9d8_4bd2_b6b5_124fee6cc14d);
const IID_CREATE_COMP_CTRL_COMPLETED: Guid =
    Guid::from_u128(0x02fab84b_1428_4fb7_ad45_1b2e64736184);
const IID_CALL_CDP_COMPLETED: Guid = Guid::from_u128(0x5c4889f0_5ef6_4c5a_952c_d8f1b92d0574);
const IID_CAPTURE_PREVIEW_COMPLETED: Guid = Guid::from_u128(0x697e05e9_3d8f_45fa_96f4_8ffe1ededaf5);
const IID_CLEAR_BROWSING_DATA_COMPLETED: Guid =
    Guid::from_u128(0xe9710a06_1d1d_49b2_8234_226f35846ae5);
const IID_NAV_STARTING_HANDLER: Guid = Guid::from_u128(0x9adbe429_f36d_432b_9ddc_f8881fbd76e3);
const IID_NAV_COMPLETED_HANDLER: Guid = Guid::from_u128(0xd33a35bf_1c49_4f98_93ab_006e0533fe1c);
const IID_SOURCE_CHANGED_HANDLER: Guid = Guid::from_u128(0x3c067f9f_5388_4772_8b48_79f7ef1ab37c);
const IID_HISTORY_CHANGED_HANDLER: Guid = Guid::from_u128(0xc79a420c_efd9_4058_9295_3e8b4bcab645);
const IID_TITLE_CHANGED_HANDLER: Guid = Guid::from_u128(0xf5f2b923_953e_4042_9f95_f3a118e1afd4);
const IID_DOM_CONTENT_LOADED_HANDLER: Guid =
    Guid::from_u128(0x4bac7e9c_199e_49ed_87ed_249303acf019);
const IID_NEW_WINDOW_HANDLER: Guid = Guid::from_u128(0xd4c185fe_c81c_4989_97af_2d3fa7ab5651);
const IID_ACCEL_KEY_HANDLER: Guid = Guid::from_u128(0xb29c7e28_fa79_41a8_8e44_65811c76dcb2);
const IID_CURSOR_CHANGED_HANDLER: Guid = Guid::from_u128(0x9da43ccc_26e1_4dad_b56c_d8961c94c571);
const IID_CDP_EVENT_HANDLER: Guid = Guid::from_u128(0xe2fda4be_5456_406c_a261_3d452138362c);
const IID_WEB_MESSAGE_HANDLER: Guid = Guid::from_u128(0x57213f19_00e6_49fa_8e07_898ea01ecbd2);
const IID_DOWNLOAD_STARTING_HANDLER: Guid = Guid::from_u128(0xefedc989_c396_41ca_83f7_07f845a55724);
const IID_BYTES_RECEIVED_CHANGED_HANDLER: Guid =
    Guid::from_u128(0x828e8ab6_d94c_4264_9cef_5217170d6251);
const IID_DOWNLOAD_STATE_CHANGED_HANDLER: Guid =
    Guid::from_u128(0x81336594_7ede_4ba9_bf71_acf0a95b58dd);
const IID_PROCESS_FAILED_HANDLER: Guid = Guid::from_u128(0x79e0aea4_990b_42d9_aa1d_0fcc2e5bc7f1);
const IID_SCRIPT_DIALOG_HANDLER: Guid = Guid::from_u128(0xef381bf9_afa8_4e37_91c4_8ac48524bdfb);

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct WinRect {
    pub left: i32,
    pub top: i32,
    pub right: i32,
    pub bottom: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct WinPoint {
    pub x: i32,
    pub y: i32,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct CoreWebView2Color {
    pub a: u8,
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub(crate) struct EventRegistrationToken {
    pub value: i64,
}

#[link(name = "ole32")]
unsafe extern "system" {
    fn CoTaskMemFree(pv: *mut c_void);
    fn CreateStreamOnHGlobal(
        hglobal: isize,
        delete_on_release: i32,
        ppstm: *mut *mut c_void,
    ) -> HResult;
    fn GetHGlobalFromStream(pstm: *mut c_void, phglobal: *mut isize) -> HResult;
}

#[link(name = "kernel32")]
unsafe extern "system" {
    fn LoadLibraryW(filename: *const u16) -> isize;
    fn GetProcAddress(module: isize, proc_name: *const u8) -> *const c_void;
    fn GlobalLock(hmem: isize) -> *const c_void;
    fn GlobalUnlock(hmem: isize) -> i32;
    fn GlobalSize(hmem: isize) -> usize;
}

#[link(name = "advapi32")]
unsafe extern "system" {
    fn RegOpenKeyExW(
        hkey: isize,
        sub_key: *const u16,
        options: u32,
        sam_desired: u32,
        result: *mut isize,
    ) -> i32;
    fn RegQueryValueExW(
        hkey: isize,
        value_name: *const u16,
        reserved: *mut u32,
        ty: *mut u32,
        data: *mut u8,
        lpcb_data: *mut u32,
    ) -> i32;
    fn RegCloseKey(hkey: isize) -> i32;
}

const HKEY_CURRENT_USER: isize = 0x8000_0001_u32 as i32 as isize;
const HKEY_LOCAL_MACHINE: isize = 0x8000_0002_u32 as i32 as isize;
const KEY_READ: u32 = 0x20019;
const REG_SZ: u32 = 1;

pub(crate) fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

pub(crate) unsafe fn read_wide_z(ptr: *const u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let mut len = 0usize;
    unsafe {
        while *ptr.add(len) != 0 {
            len += 1;
        }
        String::from_utf16_lossy(std::slice::from_raw_parts(ptr, len))
    }
}

pub(crate) unsafe fn take_co_string(ptr: *mut u16) -> String {
    if ptr.is_null() {
        return String::new();
    }
    let out = unsafe { read_wide_z(ptr) };
    unsafe { CoTaskMemFree(ptr as *mut c_void) };
    out
}

pub(crate) fn hr_ok(hr: HResult, label: &str) -> Result<(), String> {
    if hr >= 0 {
        Ok(())
    } else {
        Err(format!("{label} failed (HRESULT 0x{:08x})", hr as u32))
    }
}

// ---------------------------------------------------------------------------
// Reference-counted COM smart pointer
// ---------------------------------------------------------------------------

#[repr(transparent)]
pub(crate) struct ComPtr {
    raw: *mut c_void,
}

impl ComPtr {
    /// Wrap a pointer already owned by the caller (does NOT `AddRef`).
    pub(crate) unsafe fn from_raw(raw: *mut c_void) -> Option<Self> {
        (!raw.is_null()).then_some(Self { raw })
    }

    /// Borrow a pointer from a COM callback and take an owning reference (`AddRef`).
    pub(crate) unsafe fn from_borrowed(raw: *mut c_void) -> Option<Self> {
        if raw.is_null() {
            return None;
        }
        let ptr = Self { raw };
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> u32 = ptr.vtable_fn(1);
            f(ptr.raw);
        }
        Some(ptr)
    }

    pub(crate) fn as_raw(&self) -> *mut c_void {
        self.raw
    }

    #[inline]
    pub(crate) unsafe fn vtable_fn<F: Copy>(&self, slot: usize) -> F {
        unsafe {
            let vtable = *(self.raw as *const *const *const c_void);
            let fn_ptr = *vtable.add(slot);
            std::mem::transmute_copy(&fn_ptr)
        }
    }

    pub(crate) fn query_interface(&self, iid: &Guid) -> Result<ComPtr, String> {
        let mut out: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> HResult =
                self.vtable_fn(0);
            f(self.raw, iid, &mut out)
        };
        hr_ok(hr, "QueryInterface")?;
        unsafe { ComPtr::from_raw(out) }.ok_or_else(|| "QueryInterface returned null".into())
    }
}

impl Clone for ComPtr {
    fn clone(&self) -> Self {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> u32 = self.vtable_fn(1);
            f(self.raw);
        }
        Self { raw: self.raw }
    }
}

impl Drop for ComPtr {
    fn drop(&mut self) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> u32 = self.vtable_fn(2);
            f(self.raw);
        }
    }
}

// ---------------------------------------------------------------------------
// Generic COM callback objects (Invoke with 1 or 2 arguments)
// ---------------------------------------------------------------------------

#[repr(C)]
struct Handler2Vtable<A, B> {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> HResult,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    invoke: unsafe extern "system" fn(*mut c_void, A, B) -> HResult,
}

#[repr(C)]
struct Handler2Box<A, B> {
    vtable: *const Handler2Vtable<A, B>,
    refs: AtomicU32,
    iid: Guid,
    callback: Box<dyn FnMut(A, B)>,
}

impl<A: 'static, B: 'static> Handler2Box<A, B> {
    const VTABLE: Handler2Vtable<A, B> = Handler2Vtable {
        query_interface: handler2_qi::<A, B>,
        add_ref: handler2_add_ref::<A, B>,
        release: handler2_release::<A, B>,
        invoke: handler2_invoke::<A, B>,
    };

    fn new(iid: Guid, callback: impl FnMut(A, B) + 'static) -> ComPtr {
        let boxed = Box::new(Self {
            vtable: &Self::VTABLE,
            refs: AtomicU32::new(1),
            iid,
            callback: Box::new(callback),
        });
        unsafe { ComPtr::from_raw(Box::into_raw(boxed) as *mut c_void).unwrap() }
    }
}

unsafe extern "system" fn handler2_qi<A, B>(
    this: *mut c_void,
    iid: *const Guid,
    out: *mut *mut c_void,
) -> HResult {
    if out.is_null() {
        return E_POINTER;
    }
    let obj = unsafe { &*(this as *const Handler2Box<A, B>) };
    let target = unsafe { *iid };
    if target == IID_IUNKNOWN || target == obj.iid {
        unsafe { *out = this };
        obj.refs.fetch_add(1, Ordering::Relaxed);
        S_OK
    } else {
        unsafe { *out = ptr::null_mut() };
        E_NOINTERFACE
    }
}

unsafe extern "system" fn handler2_add_ref<A, B>(this: *mut c_void) -> u32 {
    let obj = unsafe { &*(this as *const Handler2Box<A, B>) };
    obj.refs.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn handler2_release<A, B>(this: *mut c_void) -> u32 {
    let obj = unsafe { &*(this as *const Handler2Box<A, B>) };
    let prev = obj.refs.fetch_sub(1, Ordering::Release);
    if prev == 1 {
        std::sync::atomic::fence(Ordering::Acquire);
        unsafe { drop(Box::from_raw(this as *mut Handler2Box<A, B>)) };
    }
    prev - 1
}

unsafe extern "system" fn handler2_invoke<A, B>(this: *mut c_void, a: A, b: B) -> HResult {
    let obj = unsafe { &mut *(this as *mut Handler2Box<A, B>) };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (obj.callback)(a, b)));
    S_OK
}

#[repr(C)]
struct Handler1Vtable<A> {
    query_interface:
        unsafe extern "system" fn(*mut c_void, *const Guid, *mut *mut c_void) -> HResult,
    add_ref: unsafe extern "system" fn(*mut c_void) -> u32,
    release: unsafe extern "system" fn(*mut c_void) -> u32,
    invoke: unsafe extern "system" fn(*mut c_void, A) -> HResult,
}

#[repr(C)]
struct Handler1Box<A> {
    vtable: *const Handler1Vtable<A>,
    refs: AtomicU32,
    iid: Guid,
    callback: Box<dyn FnMut(A)>,
}

impl<A: 'static> Handler1Box<A> {
    const VTABLE: Handler1Vtable<A> = Handler1Vtable {
        query_interface: handler1_qi::<A>,
        add_ref: handler1_add_ref::<A>,
        release: handler1_release::<A>,
        invoke: handler1_invoke::<A>,
    };

    fn new(iid: Guid, callback: impl FnMut(A) + 'static) -> ComPtr {
        let boxed = Box::new(Self {
            vtable: &Self::VTABLE,
            refs: AtomicU32::new(1),
            iid,
            callback: Box::new(callback),
        });
        unsafe { ComPtr::from_raw(Box::into_raw(boxed) as *mut c_void).unwrap() }
    }
}

unsafe extern "system" fn handler1_qi<A>(
    this: *mut c_void,
    iid: *const Guid,
    out: *mut *mut c_void,
) -> HResult {
    if out.is_null() {
        return E_POINTER;
    }
    let obj = unsafe { &*(this as *const Handler1Box<A>) };
    let target = unsafe { *iid };
    if target == IID_IUNKNOWN || target == obj.iid {
        unsafe { *out = this };
        obj.refs.fetch_add(1, Ordering::Relaxed);
        S_OK
    } else {
        unsafe { *out = ptr::null_mut() };
        E_NOINTERFACE
    }
}

unsafe extern "system" fn handler1_add_ref<A>(this: *mut c_void) -> u32 {
    let obj = unsafe { &*(this as *const Handler1Box<A>) };
    obj.refs.fetch_add(1, Ordering::Relaxed) + 1
}

unsafe extern "system" fn handler1_release<A>(this: *mut c_void) -> u32 {
    let obj = unsafe { &*(this as *const Handler1Box<A>) };
    let prev = obj.refs.fetch_sub(1, Ordering::Release);
    if prev == 1 {
        std::sync::atomic::fence(Ordering::Acquire);
        unsafe { drop(Box::from_raw(this as *mut Handler1Box<A>)) };
    }
    prev - 1
}

unsafe extern "system" fn handler1_invoke<A>(this: *mut c_void, a: A) -> HResult {
    let obj = unsafe { &mut *(this as *mut Handler1Box<A>) };
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| (obj.callback)(a)));
    S_OK
}

// ---------------------------------------------------------------------------
// In-memory IStream helper (for CapturePreview PNG readback)
// ---------------------------------------------------------------------------

pub(crate) struct MemoryStream {
    ptr: ComPtr,
}

impl MemoryStream {
    pub(crate) fn new() -> Result<Self, String> {
        let mut raw: *mut c_void = ptr::null_mut();
        let hr = unsafe { CreateStreamOnHGlobal(0, 1, &mut raw) };
        hr_ok(hr, "CreateStreamOnHGlobal")?;
        let ptr = unsafe { ComPtr::from_raw(raw) }.ok_or("CreateStreamOnHGlobal returned null")?;
        Ok(Self { ptr })
    }

    pub(crate) fn as_raw(&self) -> *mut c_void {
        self.ptr.as_raw()
    }

    pub(crate) fn read_all(&self) -> Result<Vec<u8>, String> {
        let mut hglobal: isize = 0;
        let hr = unsafe { GetHGlobalFromStream(self.ptr.as_raw(), &mut hglobal) };
        hr_ok(hr, "GetHGlobalFromStream")?;
        let len = unsafe { GlobalSize(hglobal) };
        if len == 0 {
            return Ok(Vec::new());
        }
        let data = unsafe { GlobalLock(hglobal) };
        if data.is_null() {
            return Err("GlobalLock failed".into());
        }
        let bytes = unsafe { std::slice::from_raw_parts(data as *const u8, len).to_vec() };
        unsafe { GlobalUnlock(hglobal) };
        Ok(bytes)
    }
}

// ---------------------------------------------------------------------------
// Runtime discovery & dynamic loading
// ---------------------------------------------------------------------------

type CreateEnvInternalFn = unsafe extern "system" fn(
    check_running_instance: i32,
    runtime_type: i32,
    user_data_folder: *const u16,
    environment_options: *mut c_void,
    handler: *mut c_void,
) -> HResult;

fn reg_read_string(root: isize, subkey: &str, value_name: &str) -> Option<String> {
    let subkey_w = wide(subkey);
    let value_w = wide(value_name);
    let mut hkey: isize = 0;
    let status = unsafe { RegOpenKeyExW(root, subkey_w.as_ptr(), 0, KEY_READ, &mut hkey) };
    if status != 0 {
        return None;
    }
    let mut ty: u32 = 0;
    let mut size: u32 = 0;
    let first = unsafe {
        RegQueryValueExW(
            hkey,
            value_w.as_ptr(),
            ptr::null_mut(),
            &mut ty,
            ptr::null_mut(),
            &mut size,
        )
    };
    let result = if first == 0 && ty == REG_SZ && size >= 2 {
        let mut buf = vec![0u16; (size as usize).div_ceil(2)];
        let mut len = (buf.len() * 2) as u32;
        let second = unsafe {
            RegQueryValueExW(
                hkey,
                value_w.as_ptr(),
                ptr::null_mut(),
                &mut ty,
                buf.as_mut_ptr() as *mut u8,
                &mut len,
            )
        };
        if second == 0 {
            let trimmed = buf.iter().take_while(|&&c| c != 0).copied().collect::<Vec<_>>();
            Some(String::from_utf16_lossy(&trimmed))
        } else {
            None
        }
    } else {
        None
    };
    unsafe { RegCloseKey(hkey) };
    result.filter(|s| !s.is_empty() && s != "0.0.0.0")
}

fn arch_subdir() -> &'static str {
    #[cfg(target_arch = "aarch64")]
    {
        "arm64"
    }
    #[cfg(target_arch = "x86")]
    {
        "x86"
    }
    #[cfg(not(any(target_arch = "aarch64", target_arch = "x86")))]
    {
        "x64"
    }
}

fn runtime_dll_in_version(base: &Path, version: &str) -> Option<PathBuf> {
    let path = base
        .join(version)
        .join("EBWebView")
        .join(arch_subdir())
        .join("EmbeddedBrowserWebView.dll");
    path.is_file().then_some(path)
}

fn parse_version_tuple(name: &str) -> Option<(u32, u32, u32, u32)> {
    let mut parts = name.split('.');
    Some((
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
        parts.next()?.parse().ok()?,
    ))
}

fn scan_runtime_base(base: &Path) -> Option<PathBuf> {
    let entries = std::fs::read_dir(base).ok()?;
    let mut candidates: Vec<((u32, u32, u32, u32), PathBuf)> = Vec::new();
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name_str) = name.to_str() else { continue };
        let Some(ver) = parse_version_tuple(name_str) else { continue };
        if let Some(dll) = runtime_dll_in_version(base, name_str) {
            candidates.push((ver, dll));
        }
    }
    candidates.sort_by_key(|(ver, _)| *ver);
    candidates.pop().map(|(_, path)| path)
}

pub(crate) fn find_runtime_dll() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("KAVEX_WEBVIEW2_RUNTIME") {
        let p = PathBuf::from(explicit);
        if p.is_file() {
            return Some(p);
        }
        let nested = p.join("EBWebView").join(arch_subdir()).join("EmbeddedBrowserWebView.dll");
        if nested.is_file() {
            return Some(nested);
        }
    }

    let bases: Vec<PathBuf> = [
        std::env::var_os("ProgramFiles(x86)").map(PathBuf::from),
        std::env::var_os("ProgramFiles").map(PathBuf::from),
        std::env::var_os("LOCALAPPDATA").map(PathBuf::from),
    ]
    .into_iter()
    .flatten()
    .map(|root| root.join("Microsoft").join("EdgeWebView").join("Application"))
    .collect();

    const CLIENT_KEY: &str = "{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}";
    let reg_queries = [
        (
            HKEY_LOCAL_MACHINE,
            format!(r"SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{CLIENT_KEY}"),
        ),
        (
            HKEY_LOCAL_MACHINE,
            format!(r"SOFTWARE\Microsoft\EdgeUpdate\Clients\{CLIENT_KEY}"),
        ),
        (
            HKEY_CURRENT_USER,
            format!(r"Software\Microsoft\EdgeUpdate\Clients\{CLIENT_KEY}"),
        ),
    ];
    for (root, key) in &reg_queries {
        if let Some(version) = reg_read_string(*root, key, "pv") {
            for base in &bases {
                if let Some(dll) = runtime_dll_in_version(base, &version) {
                    return Some(dll);
                }
            }
        }
    }

    for base in &bases {
        if let Some(dll) = scan_runtime_base(base) {
            return Some(dll);
        }
    }
    None
}

fn load_create_env_fn() -> Result<CreateEnvInternalFn, String> {
    static LOADED: OnceLock<Result<usize, String>> = OnceLock::new();
    let addr = LOADED.get_or_init(|| {
        let dll = find_runtime_dll().ok_or_else(|| "Edge WebView2 Runtime not installed".to_owned())?;
        let dll_w = wide(&dll.to_string_lossy());
        let module = unsafe { LoadLibraryW(dll_w.as_ptr()) };
        if module == 0 {
            return Err(format!("LoadLibraryW failed for {}", dll.display()));
        }
        let sym = b"CreateWebViewEnvironmentWithOptionsInternal\0";
        let proc = unsafe { GetProcAddress(module, sym.as_ptr()) };
        if proc.is_null() {
            return Err("CreateWebViewEnvironmentWithOptionsInternal export missing".into());
        }
        Ok(proc as usize)
    });
    match addr {
        Ok(ptr) => Ok(unsafe { std::mem::transmute::<usize, CreateEnvInternalFn>(*ptr) }),
        Err(err) => Err(err.clone()),
    }
}

pub(crate) fn create_environment(
    user_data_folder: &Path,
    on_complete: impl FnOnce(Result<WebView2Environment, String>) + 'static,
) -> Result<(), String> {
    let create_fn = load_create_env_fn()?;
    let udf_w = wide(&user_data_folder.to_string_lossy());
    let mut on_complete = Some(on_complete);
    let handler = Handler2Box::<HResult, *mut c_void>::new(
        IID_CREATE_ENV_COMPLETED,
        move |hr, raw_env| {
            let Some(cb) = on_complete.take() else { return };
            let res = hr_ok(hr, "CreateWebViewEnvironmentWithOptionsInternal").and_then(|()| {
                let ptr = unsafe { ComPtr::from_borrowed(raw_env) }
                    .ok_or_else(|| "WebView2 environment pointer is null".to_owned())?;
                WebView2Environment::from_com(ptr)
            });
            cb(res);
        },
    );
    // check_running_instance = 1 (TRUE), runtime_type = 0 (Installed Evergreen)
    let hr = unsafe { create_fn(1, 0, udf_w.as_ptr(), ptr::null_mut(), handler.as_raw()) };
    hr_ok(hr, "CreateWebViewEnvironmentWithOptionsInternal")
}

// ---------------------------------------------------------------------------
// ICoreWebView2Environment + ICoreWebView2Environment3
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(crate) struct WebView2Environment {
    env: ComPtr,
    env3: ComPtr,
}

impl WebView2Environment {
    fn from_com(env: ComPtr) -> Result<Self, String> {
        let env3 = env.query_interface(&IID_ENVIRONMENT3)?;
        Ok(Self { env, env3 })
    }

    pub(crate) fn browser_version(&self) -> Result<String, String> {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.env.vtable_fn(5);
            f(self.env.as_raw(), &mut out)
        };
        hr_ok(hr, "get_BrowserVersionString")?;
        Ok(unsafe { take_co_string(out) })
    }

    pub(crate) fn create_composition_controller(
        &self,
        parent_hwnd: isize,
        on_complete: impl FnOnce(Result<WebView2CompositionController, String>) + 'static,
    ) -> Result<(), String> {
        let mut on_complete = Some(on_complete);
        let handler = Handler2Box::<HResult, *mut c_void>::new(
            IID_CREATE_COMP_CTRL_COMPLETED,
            move |hr, raw_comp| {
                let Some(cb) = on_complete.take() else { return };
                let res = hr_ok(hr, "CreateCoreWebView2CompositionController").and_then(|()| {
                    let comp = unsafe { ComPtr::from_borrowed(raw_comp) }
                        .ok_or_else(|| "WebView2 composition controller is null".to_owned())?;
                    WebView2CompositionController::from_com(comp)
                });
                cb(res);
            },
        );
        // ICoreWebView2Environment3::CreateCoreWebView2CompositionController is slot 9.
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, isize, *mut c_void) -> HResult =
                self.env3.vtable_fn(9);
            f(self.env3.as_raw(), parent_hwnd, handler.as_raw())
        };
        hr_ok(hr, "CreateCoreWebView2CompositionController")
    }
}

// ---------------------------------------------------------------------------
// ICoreWebView2CompositionController + ICoreWebView2Controller{,2,3}
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(crate) struct WebView2CompositionController {
    comp: ComPtr,
    ctrl: ComPtr,
    ctrl2: Option<ComPtr>,
    ctrl3: Option<ComPtr>,
}

impl WebView2CompositionController {
    fn from_com(comp: ComPtr) -> Result<Self, String> {
        let ctrl = comp.query_interface(&IID_CONTROLLER)?;
        let ctrl2 = comp.query_interface(&IID_CONTROLLER2).ok();
        let ctrl3 = comp.query_interface(&IID_CONTROLLER3).ok();
        Ok(Self {
            comp,
            ctrl,
            ctrl2,
            ctrl3,
        })
    }

    pub(crate) fn core_webview2(&self) -> Result<WebView2, String> {
        let mut out: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HResult =
                self.ctrl.vtable_fn(25);
            f(self.ctrl.as_raw(), &mut out)
        };
        hr_ok(hr, "get_CoreWebView2")?;
        let raw = unsafe { ComPtr::from_raw(out) }.ok_or("get_CoreWebView2 returned null")?;
        Ok(WebView2::from_com(raw))
    }

    pub(crate) fn set_root_visual_target(&self, visual: *mut c_void) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HResult =
                self.comp.vtable_fn(4);
            f(self.comp.as_raw(), visual)
        };
        hr_ok(hr, "put_RootVisualTarget")
    }

    pub(crate) fn send_mouse_input(
        &self,
        kind: i32,
        virtual_keys: u32,
        mouse_data: u32,
        point: WinPoint,
    ) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32, u32, u32, WinPoint) -> HResult =
                self.comp.vtable_fn(5);
            f(self.comp.as_raw(), kind, virtual_keys, mouse_data, point)
        };
        hr_ok(hr, "SendMouseInput")
    }

    pub(crate) fn system_cursor_id(&self) -> Result<u32, String> {
        let mut id: u32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut u32) -> HResult =
                self.comp.vtable_fn(8);
            f(self.comp.as_raw(), &mut id)
        };
        hr_ok(hr, "get_SystemCursorId")?;
        Ok(id)
    }

    pub(crate) fn add_cursor_changed(
        &self,
        mut on_event: impl FnMut(u32) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_CURSOR_CHANGED_HANDLER,
            move |raw_sender, _| {
                let Some(sender) = (unsafe { ComPtr::from_borrowed(raw_sender) }) else {
                    return;
                };
                let mut id: u32 = 0;
                let hr = unsafe {
                    let f: unsafe extern "system" fn(*mut c_void, *mut u32) -> HResult =
                        sender.vtable_fn(8);
                    f(sender.as_raw(), &mut id)
                };
                if hr >= 0 {
                    on_event(id);
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.comp.vtable_fn(9);
            f(self.comp.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_CursorChanged")?;
        Ok(token)
    }

    pub(crate) fn set_is_visible(&self, visible: bool) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult =
                self.ctrl.vtable_fn(4);
            f(self.ctrl.as_raw(), i32::from(visible))
        };
        hr_ok(hr, "put_IsVisible")
    }

    pub(crate) fn set_bounds(&self, bounds: WinRect) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, WinRect) -> HResult =
                self.ctrl.vtable_fn(6);
            f(self.ctrl.as_raw(), bounds)
        };
        hr_ok(hr, "put_Bounds")
    }

    pub(crate) fn set_zoom_factor(&self, zoom: f64) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, f64) -> HResult =
                self.ctrl.vtable_fn(8);
            f(self.ctrl.as_raw(), zoom)
        };
        hr_ok(hr, "put_ZoomFactor")
    }

    pub(crate) fn move_focus(&self, reason: i32) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult =
                self.ctrl.vtable_fn(12);
            f(self.ctrl.as_raw(), reason)
        };
        hr_ok(hr, "MoveFocus")
    }

    pub(crate) fn add_accelerator_key_pressed(
        &self,
        mut on_event: impl FnMut(AcceleratorKeyEvent) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_ACCEL_KEY_HANDLER,
            move |_, raw_args| {
                if let Some(ptr) = unsafe { ComPtr::from_borrowed(raw_args) } {
                    on_event(AcceleratorKeyEvent { ptr });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.ctrl.vtable_fn(19);
            f(self.ctrl.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_AcceleratorKeyPressed")?;
        Ok(token)
    }

    pub(crate) fn notify_parent_window_position_changed(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.ctrl.vtable_fn(23);
            f(self.ctrl.as_raw())
        };
        hr_ok(hr, "NotifyParentWindowPositionChanged")
    }

    pub(crate) fn close(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.ctrl.vtable_fn(24);
            f(self.ctrl.as_raw())
        };
        hr_ok(hr, "Controller::Close")
    }

    pub(crate) fn set_default_background_color(&self, color: CoreWebView2Color) {
        if let Some(ctrl2) = &self.ctrl2 {
            unsafe {
                let f: unsafe extern "system" fn(*mut c_void, CoreWebView2Color) -> HResult =
                    ctrl2.vtable_fn(27);
                let _ = f(ctrl2.as_raw(), color);
            }
        }
    }

    pub(crate) fn set_rasterization_scale(&self, scale: f64) {
        if let Some(ctrl3) = &self.ctrl3 {
            unsafe {
                let f: unsafe extern "system" fn(*mut c_void, f64) -> HResult =
                    ctrl3.vtable_fn(29);
                let _ = f(ctrl3.as_raw(), scale);
            }
        }
    }

    pub(crate) fn set_should_detect_monitor_scale_changes(&self, detect: bool) {
        if let Some(ctrl3) = &self.ctrl3 {
            unsafe {
                let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult =
                    ctrl3.vtable_fn(31);
                let _ = f(ctrl3.as_raw(), i32::from(detect));
            }
        }
    }

    pub(crate) fn set_bounds_mode(&self, mode: i32) {
        if let Some(ctrl3) = &self.ctrl3 {
            unsafe {
                let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult =
                    ctrl3.vtable_fn(35);
                let _ = f(ctrl3.as_raw(), mode);
            }
        }
    }
}

// ---------------------------------------------------------------------------
// ICoreWebView2 (+ _2, _11)
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub(crate) struct WebView2 {
    wv: ComPtr,
    wv2: Option<ComPtr>,
    wv11: Option<ComPtr>,
}

impl WebView2 {
    fn from_com(wv: ComPtr) -> Self {
        let wv2 = wv.query_interface(&IID_WEBVIEW2_2).ok();
        let wv11 = wv.query_interface(&IID_WEBVIEW2_11).ok();
        Self { wv, wv2, wv11 }
    }

    pub(crate) fn settings(&self) -> Result<WebView2Settings, String> {
        let mut out: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HResult =
                self.wv.vtable_fn(3);
            f(self.wv.as_raw(), &mut out)
        };
        hr_ok(hr, "get_Settings")?;
        let ptr = unsafe { ComPtr::from_raw(out) }.ok_or("get_Settings returned null")?;
        Ok(WebView2Settings { ptr })
    }

    pub(crate) fn source(&self) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.wv.vtable_fn(4);
            f(self.wv.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { take_co_string(out) }
        } else {
            String::new()
        }
    }

    pub(crate) fn navigate(&self, uri: &str) -> Result<(), String> {
        let uri_w = wide(uri);
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16) -> HResult =
                self.wv.vtable_fn(5);
            f(self.wv.as_raw(), uri_w.as_ptr())
        };
        hr_ok(hr, "Navigate")
    }

    pub(crate) fn navigate_to_string(&self, html: &str) -> Result<(), String> {
        let html_w = wide(html);
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16) -> HResult =
                self.wv.vtable_fn(6);
            f(self.wv.as_raw(), html_w.as_ptr())
        };
        hr_ok(hr, "NavigateToString")
    }

    pub(crate) fn reload(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.wv.vtable_fn(31);
            f(self.wv.as_raw())
        };
        hr_ok(hr, "Reload")
    }

    pub(crate) fn stop(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.wv.vtable_fn(43);
            f(self.wv.as_raw())
        };
        hr_ok(hr, "Stop")
    }

    pub(crate) fn can_go_back(&self) -> bool {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.wv.vtable_fn(38);
            f(self.wv.as_raw(), &mut out)
        };
        hr >= 0 && out != 0
    }

    pub(crate) fn can_go_forward(&self) -> bool {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.wv.vtable_fn(39);
            f(self.wv.as_raw(), &mut out)
        };
        hr >= 0 && out != 0
    }

    pub(crate) fn go_back(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.wv.vtable_fn(40);
            f(self.wv.as_raw())
        };
        hr_ok(hr, "GoBack")
    }

    pub(crate) fn go_forward(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.wv.vtable_fn(41);
            f(self.wv.as_raw())
        };
        hr_ok(hr, "GoForward")
    }

    pub(crate) fn document_title(&self) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.wv.vtable_fn(48);
            f(self.wv.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { take_co_string(out) }
        } else {
            String::new()
        }
    }

    pub(crate) fn open_devtools_window(&self) -> Result<(), String> {
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.wv.vtable_fn(51);
            f(self.wv.as_raw())
        };
        hr_ok(hr, "OpenDevToolsWindow")
    }

    pub(crate) fn post_web_message_as_string(&self, msg: &str) -> Result<(), String> {
        let msg_w = wide(msg);
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16) -> HResult =
                self.wv.vtable_fn(33);
            f(self.wv.as_raw(), msg_w.as_ptr())
        };
        hr_ok(hr, "PostWebMessageAsString")
    }

    pub(crate) fn add_script_to_execute_on_document_created(&self, js: &str) -> Result<(), String> {
        let js_w = wide(js);
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16, *mut c_void) -> HResult =
                self.wv.vtable_fn(27);
            f(self.wv.as_raw(), js_w.as_ptr(), ptr::null_mut())
        };
        hr_ok(hr, "AddScriptToExecuteOnDocumentCreated")
    }

    pub(crate) fn capture_preview_png(
        &self,
        on_complete: impl FnOnce(Result<Vec<u8>, String>) + 'static,
    ) -> Result<(), String> {
        let stream = MemoryStream::new()?;
        let stream_raw = stream.as_raw();
        let mut state = Some((stream, on_complete));
        let handler = Handler1Box::<HResult>::new(IID_CAPTURE_PREVIEW_COMPLETED, move |hr| {
            let Some((stream, cb)) = state.take() else { return };
            let res = hr_ok(hr, "CapturePreview").and_then(|()| stream.read_all());
            cb(res);
        });
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32, *mut c_void, *mut c_void) -> HResult =
                self.wv.vtable_fn(30);
            f(
                self.wv.as_raw(),
                CAPTURE_FORMAT_PNG,
                stream_raw,
                handler.as_raw(),
            )
        };
        hr_ok(hr, "CapturePreview")
    }

    /// Clears `kinds` (COREWEBVIEW2_BROWSING_DATA_KINDS) from the profile every preview shares.
    pub(crate) fn clear_browsing_data(
        &self,
        kinds: i32,
        on_complete: impl FnOnce(Result<(), String>) + 'static,
    ) -> Result<(), String> {
        let wv13 = self.wv.query_interface(&IID_WEBVIEW2_13)?;
        let mut out: *mut c_void = ptr::null_mut();
        // ICoreWebView2_13::get_Profile is slot 105.
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HResult =
                wv13.vtable_fn(105);
            f(wv13.as_raw(), &mut out)
        };
        hr_ok(hr, "get_Profile")?;
        let profile = unsafe { ComPtr::from_raw(out) }.ok_or("get_Profile returned null")?;
        let profile2 = profile.query_interface(&IID_PROFILE2)?;
        let mut on_complete = Some(on_complete);
        let handler = Handler1Box::<HResult>::new(IID_CLEAR_BROWSING_DATA_COMPLETED, move |hr| {
            if let Some(cb) = on_complete.take() {
                cb(hr_ok(hr, "ClearBrowsingData"));
            }
        });
        // ICoreWebView2Profile2::ClearBrowsingData is slot 10.
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32, *mut c_void) -> HResult =
                profile2.vtable_fn(10);
            f(profile2.as_raw(), kinds, handler.as_raw())
        };
        hr_ok(hr, "ClearBrowsingData")
    }

    pub(crate) fn call_cdp(
        &self,
        method: &str,
        params_json: &str,
        on_complete: impl FnOnce(Result<String, String>) + 'static,
    ) -> Result<(), String> {
        let method_w = wide(method);
        let params_w = wide(params_json);
        let mut on_complete = Some(on_complete);
        let handler = Handler2Box::<HResult, *const u16>::new(
            IID_CALL_CDP_COMPLETED,
            move |hr, raw_json| {
                let Some(cb) = on_complete.take() else { return };
                let res = hr_ok(hr, "CallDevToolsProtocolMethod")
                    .map(|()| unsafe { read_wide_z(raw_json) });
                cb(res);
            },
        );
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *const u16,
                *const u16,
                *mut c_void,
            ) -> HResult = self.wv.vtable_fn(36);
            f(
                self.wv.as_raw(),
                method_w.as_ptr(),
                params_w.as_ptr(),
                handler.as_raw(),
            )
        };
        hr_ok(hr, "CallDevToolsProtocolMethod")
    }

    pub(crate) fn call_cdp_for_session(
        &self,
        session_id: &str,
        method: &str,
        params_json: &str,
        on_complete: impl FnOnce(Result<String, String>) + 'static,
    ) -> Result<(), String> {
        let Some(wv11) = &self.wv11 else {
            return Err("ICoreWebView2_11 unavailable".into());
        };
        let sid_w = wide(session_id);
        let method_w = wide(method);
        let params_w = wide(params_json);
        let mut on_complete = Some(on_complete);
        let handler = Handler2Box::<HResult, *const u16>::new(
            IID_CALL_CDP_COMPLETED,
            move |hr, raw_json| {
                let Some(cb) = on_complete.take() else { return };
                let res = hr_ok(hr, "CallDevToolsProtocolMethodForSession")
                    .map(|()| unsafe { read_wide_z(raw_json) });
                cb(res);
            },
        );
        // ICoreWebView2_11::CallDevToolsProtocolMethodForSession is slot 99.
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *const u16,
                *const u16,
                *const u16,
                *mut c_void,
            ) -> HResult = wv11.vtable_fn(99);
            f(
                wv11.as_raw(),
                sid_w.as_ptr(),
                method_w.as_ptr(),
                params_w.as_ptr(),
                handler.as_raw(),
            )
        };
        hr_ok(hr, "CallDevToolsProtocolMethodForSession")
    }

    pub(crate) fn on_cdp_event(
        &self,
        event_name: &str,
        mut on_event: impl FnMut(String, Option<String>) + 'static,
    ) -> Result<(ComPtr, EventRegistrationToken), String> {
        let name_w = wide(event_name);
        let mut raw_recv: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16, *mut *mut c_void) -> HResult =
                self.wv.vtable_fn(42);
            f(self.wv.as_raw(), name_w.as_ptr(), &mut raw_recv)
        };
        hr_ok(hr, "GetDevToolsProtocolEventReceiver")?;
        let receiver = unsafe { ComPtr::from_raw(raw_recv) }
            .ok_or("GetDevToolsProtocolEventReceiver returned null")?;
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_CDP_EVENT_HANDLER,
            move |_, raw_args| {
                let Some(args) = (unsafe { ComPtr::from_borrowed(raw_args) }) else {
                    return;
                };
                let mut json_ptr: *mut u16 = ptr::null_mut();
                let hr = unsafe {
                    let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                        args.vtable_fn(3);
                    f(args.as_raw(), &mut json_ptr)
                };
                if hr < 0 {
                    return;
                }
                let json = unsafe { take_co_string(json_ptr) };
                let session_id = args.query_interface(&IID_DEVTOOLS_EVENT_ARGS2).ok().and_then(|a2| {
                    let mut sid_ptr: *mut u16 = ptr::null_mut();
                    let hr = unsafe {
                        let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                            a2.vtable_fn(4);
                        f(a2.as_raw(), &mut sid_ptr)
                    };
                    if hr >= 0 && !sid_ptr.is_null() {
                        let s = unsafe { take_co_string(sid_ptr) };
                        (!s.is_empty()).then_some(s)
                    } else {
                        None
                    }
                });
                on_event(json, session_id);
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = receiver.vtable_fn(3);
            f(receiver.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_DevToolsProtocolEventReceived")?;
        Ok((receiver, token))
    }

    pub(crate) fn add_navigation_starting(
        &self,
        mut on_event: impl FnMut(NavigationStartingEvent) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_NAV_STARTING_HANDLER,
            move |_, raw_args| {
                if let Some(ptr) = unsafe { ComPtr::from_borrowed(raw_args) } {
                    on_event(NavigationStartingEvent { ptr });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(7);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_NavigationStarting")?;
        Ok(token)
    }

    pub(crate) fn add_source_changed(
        &self,
        mut on_event: impl FnMut() + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler =
            Handler2Box::<*mut c_void, *mut c_void>::new(IID_SOURCE_CHANGED_HANDLER, move |_, _| {
                on_event();
            });
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(11);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_SourceChanged")?;
        Ok(token)
    }

    pub(crate) fn add_history_changed(
        &self,
        mut on_event: impl FnMut() + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler =
            Handler2Box::<*mut c_void, *mut c_void>::new(IID_HISTORY_CHANGED_HANDLER, move |_, _| {
                on_event();
            });
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(13);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_HistoryChanged")?;
        Ok(token)
    }

    pub(crate) fn add_navigation_completed(
        &self,
        mut on_event: impl FnMut(NavigationCompletedEvent) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_NAV_COMPLETED_HANDLER,
            move |_, raw_args| {
                if let Some(ptr) = unsafe { ComPtr::from_borrowed(raw_args) } {
                    on_event(NavigationCompletedEvent { ptr });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(15);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_NavigationCompleted")?;
        Ok(token)
    }

    pub(crate) fn add_dom_content_loaded(
        &self,
        mut on_event: impl FnMut() + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let Some(wv2) = &self.wv2 else {
            return Ok(EventRegistrationToken::default());
        };
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_DOM_CONTENT_LOADED_HANDLER,
            move |_, _| on_event(),
        );
        let mut token = EventRegistrationToken::default();
        // ICoreWebView2_2::add_DOMContentLoaded is slot 64.
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = wv2.vtable_fn(64);
            f(wv2.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_DOMContentLoaded")?;
        Ok(token)
    }

    pub(crate) fn add_document_title_changed(
        &self,
        mut on_event: impl FnMut() + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler =
            Handler2Box::<*mut c_void, *mut c_void>::new(IID_TITLE_CHANGED_HANDLER, move |_, _| {
                on_event();
            });
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(46);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_DocumentTitleChanged")?;
        Ok(token)
    }

    pub(crate) fn add_new_window_requested(
        &self,
        mut on_event: impl FnMut(NewWindowRequestedEvent) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_NEW_WINDOW_HANDLER,
            move |_, raw_args| {
                if let Some(ptr) = unsafe { ComPtr::from_borrowed(raw_args) } {
                    on_event(NewWindowRequestedEvent { ptr });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(44);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_NewWindowRequested")?;
        Ok(token)
    }

    /// ICoreWebView2_4::add_DownloadStarting is slot 75.
    pub(crate) fn add_download_starting(
        &self,
        mut on_event: impl FnMut(DownloadStartingEvent) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let wv4 = self.wv.query_interface(&IID_WEBVIEW2_4)?;
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_DOWNLOAD_STARTING_HANDLER,
            move |_, raw_args| {
                if let Some(ptr) = unsafe { ComPtr::from_borrowed(raw_args) } {
                    on_event(DownloadStartingEvent { ptr });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = wv4.vtable_fn(75);
            f(wv4.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_DownloadStarting")?;
        Ok(token)
    }

    pub(crate) fn add_web_message_received(
        &self,
        mut on_event: impl FnMut(String) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_WEB_MESSAGE_HANDLER,
            move |_, raw_args| {
                let Some(args) = (unsafe { ComPtr::from_borrowed(raw_args) }) else {
                    return;
                };
                let mut out: *mut u16 = ptr::null_mut();
                let hr = unsafe {
                    let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                        args.vtable_fn(5);
                    f(args.as_raw(), &mut out)
                };
                if hr >= 0 && !out.is_null() {
                    on_event(unsafe { take_co_string(out) });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(34);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_WebMessageReceived")?;
        Ok(token)
    }

    /// Raised only while default script dialogs are off (`AreDefaultScriptDialogsEnabled`).
    pub(crate) fn add_script_dialog_opening(
        &self,
        mut on_event: impl FnMut(ScriptDialogEvent) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_SCRIPT_DIALOG_HANDLER,
            move |_, raw_args| {
                if let Some(ptr) = unsafe { ComPtr::from_borrowed(raw_args) } {
                    on_event(ScriptDialogEvent { ptr });
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(21);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_ScriptDialogOpening")?;
        Ok(token)
    }

    pub(crate) fn add_process_failed(
        &self,
        mut on_event: impl FnMut(i32) + 'static,
    ) -> Result<EventRegistrationToken, String> {
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(
            IID_PROCESS_FAILED_HANDLER,
            move |_, raw_args| {
                let Some(args) = (unsafe { ComPtr::from_borrowed(raw_args) }) else {
                    return;
                };
                let mut kind: i32 = 0;
                let hr = unsafe {
                    let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                        args.vtable_fn(3);
                    f(args.as_raw(), &mut kind)
                };
                if hr >= 0 {
                    on_event(kind);
                }
            },
        );
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.wv.vtable_fn(25);
            f(self.wv.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, "add_ProcessFailed")?;
        Ok(token)
    }

    pub(crate) fn as_raw(&self) -> *mut c_void {
        self.wv.as_raw()
    }
}

// ---------------------------------------------------------------------------
// Settings & Event Args
// ---------------------------------------------------------------------------

pub(crate) struct WebView2Settings {
    ptr: ComPtr,
}

impl WebView2Settings {
    fn put_bool(&self, slot: usize, val: bool) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult =
                self.ptr.vtable_fn(slot);
            let _ = f(self.ptr.as_raw(), i32::from(val));
        }
    }

    pub(crate) fn set_are_default_script_dialogs_enabled(&self, val: bool) {
        self.put_bool(8, val);
    }

    pub(crate) fn set_is_status_bar_enabled(&self, val: bool) {
        self.put_bool(10, val);
    }

    pub(crate) fn set_are_devtools_enabled(&self, val: bool) {
        self.put_bool(12, val);
    }

    pub(crate) fn set_are_default_context_menus_enabled(&self, val: bool) {
        self.put_bool(14, val);
    }

    pub(crate) fn set_is_zoom_control_enabled(&self, val: bool) {
        self.put_bool(18, val);
    }

    pub(crate) fn set_is_built_in_error_page_enabled(&self, val: bool) {
        self.put_bool(20, val);
    }
}

pub(crate) struct NavigationStartingEvent {
    ptr: ComPtr,
}

impl NavigationStartingEvent {
    pub(crate) fn uri(&self) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.ptr.vtable_fn(3);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { take_co_string(out) }
        } else {
            String::new()
        }
    }

    pub(crate) fn set_cancel(&self, cancel: bool) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult = self.ptr.vtable_fn(8);
            let _ = f(self.ptr.as_raw(), i32::from(cancel));
        }
    }
}

pub(crate) struct NavigationCompletedEvent {
    ptr: ComPtr,
}

impl NavigationCompletedEvent {
    pub(crate) fn is_success(&self) -> bool {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.ptr.vtable_fn(3);
            f(self.ptr.as_raw(), &mut out)
        };
        hr >= 0 && out != 0
    }

    pub(crate) fn web_error_status(&self) -> i32 {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.ptr.vtable_fn(4);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { out } else { 0 }
    }
}

pub(crate) fn web_error_message(status: i32) -> &'static str {
    match status {
        1 => "net::ERR_CERT_COMMON_NAME_INVALID",
        2 => "net::ERR_CERT_DATE_INVALID",
        3 => "net::ERR_BAD_SSL_CLIENT_AUTH_CERT",
        4 => "net::ERR_CERT_REVOKED",
        5 => "net::ERR_CERT_INVALID",
        6 => "net::ERR_ADDRESS_UNREACHABLE",
        7 => "net::ERR_CONNECTION_TIMED_OUT",
        8 => "net::ERR_INVALID_HTTP_RESPONSE",
        9 => "net::ERR_CONNECTION_ABORTED",
        10 => "net::ERR_CONNECTION_RESET",
        11 => "net::ERR_INTERNET_DISCONNECTED",
        12 => "net::ERR_CONNECTION_REFUSED",
        13 => "net::ERR_NAME_NOT_RESOLVED",
        14 => "net::ERR_ABORTED",
        15 => "net::ERR_TOO_MANY_REDIRECTS",
        _ => "Navigation failed",
    }
}

pub(crate) struct NewWindowRequestedEvent {
    ptr: ComPtr,
}

impl NewWindowRequestedEvent {
    pub(crate) fn uri(&self) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.ptr.vtable_fn(3);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { take_co_string(out) }
        } else {
            String::new()
        }
    }

    pub(crate) fn set_new_window(&self, webview: &WebView2) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut c_void) -> HResult =
                self.ptr.vtable_fn(4);
            let _ = f(self.ptr.as_raw(), webview.as_raw());
        }
    }

    pub(crate) fn set_handled(&self, handled: bool) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult = self.ptr.vtable_fn(6);
            let _ = f(self.ptr.as_raw(), i32::from(handled));
        }
    }

    pub(crate) fn is_user_initiated(&self) -> bool {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.ptr.vtable_fn(8);
            f(self.ptr.as_raw(), &mut out)
        };
        hr >= 0 && out != 0
    }

    pub(crate) fn deferral(&self) -> Option<Deferral> {
        let mut out: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HResult =
                self.ptr.vtable_fn(9);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { ComPtr::from_raw(out) }.map(|ptr| Deferral { ptr })
        } else {
            None
        }
    }
}

/// `ICoreWebView2ScriptDialogOpeningEventArgs`: Uri 3, Kind 4, Message 5,
/// Accept 6, DefaultText 7, ResultText 8, put_ResultText 9, GetDeferral 10.
pub(crate) struct ScriptDialogEvent {
    ptr: ComPtr,
}

impl ScriptDialogEvent {
    fn string(&self, slot: usize) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.ptr.vtable_fn(slot);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { unsafe { take_co_string(out) } } else { String::new() }
    }

    /// COREWEBVIEW2_SCRIPT_DIALOG_KIND: alert 0, confirm 1, prompt 2, beforeunload 3.
    pub(crate) fn kind(&self) -> &'static str {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult = self.ptr.vtable_fn(4);
            f(self.ptr.as_raw(), &mut out)
        };
        match (hr >= 0).then_some(out) {
            Some(1) => "confirm",
            Some(2) => "prompt",
            Some(3) => "beforeunload",
            _ => "alert",
        }
    }

    pub(crate) fn message(&self) -> String {
        self.string(5)
    }

    pub(crate) fn default_text(&self) -> String {
        self.string(7)
    }

    pub(crate) fn accept(&self) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.ptr.vtable_fn(6);
            let _ = f(self.ptr.as_raw());
        }
    }

    pub(crate) fn set_result_text(&self, text: &str) {
        let text = wide(text);
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16) -> HResult = self.ptr.vtable_fn(9);
            let _ = f(self.ptr.as_raw(), text.as_ptr());
        }
    }

    pub(crate) fn deferral(&self) -> Option<Deferral> {
        let mut out: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HResult =
                self.ptr.vtable_fn(10);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { unsafe { ComPtr::from_raw(out) }.map(|ptr| Deferral { ptr }) } else { None }
    }
}

/// ICoreWebView2DownloadStartingEventArgs.
pub(crate) struct DownloadStartingEvent {
    ptr: ComPtr,
}

impl DownloadStartingEvent {
    pub(crate) fn operation(&self) -> Option<DownloadOperation> {
        let mut out: *mut c_void = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut c_void) -> HResult =
                self.ptr.vtable_fn(3);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { ComPtr::from_raw(out) }.map(|ptr| DownloadOperation { ptr })
        } else {
            None
        }
    }

    pub(crate) fn set_cancel(&self, cancel: bool) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult = self.ptr.vtable_fn(5);
            let _ = f(self.ptr.as_raw(), i32::from(cancel));
        }
    }

    /// The path WebView2 would use, whose file name is the one it suggests.
    pub(crate) fn result_file_path(&self) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.ptr.vtable_fn(6);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { take_co_string(out) }
        } else {
            String::new()
        }
    }

    pub(crate) fn set_result_file_path(&self, path: &str) -> Result<(), String> {
        let path_w = wide(path);
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *const u16) -> HResult = self.ptr.vtable_fn(7);
            f(self.ptr.as_raw(), path_w.as_ptr())
        };
        hr_ok(hr, "put_ResultFilePath")
    }

    /// Handled hides Edge's own download flyout.
    pub(crate) fn set_handled(&self, handled: bool) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult = self.ptr.vtable_fn(9);
            let _ = f(self.ptr.as_raw(), i32::from(handled));
        }
    }
}

/// ICoreWebView2DownloadOperation.
pub(crate) struct DownloadOperation {
    ptr: ComPtr,
}

pub(crate) const DOWNLOAD_STATE_INTERRUPTED: i32 = 1;
pub(crate) const DOWNLOAD_STATE_COMPLETED: i32 = 2;

impl DownloadOperation {
    fn add_handler(
        &self,
        slot: usize,
        iid: Guid,
        label: &str,
        mut on_event: impl FnMut(&DownloadOperation) + 'static,
    ) -> Result<(), String> {
        // The sender is the operation itself: holding it here would keep it alive forever.
        let handler = Handler2Box::<*mut c_void, *mut c_void>::new(iid, move |sender, _| {
            if let Some(ptr) = unsafe { ComPtr::from_borrowed(sender) } {
                on_event(&DownloadOperation { ptr });
            }
        });
        let mut token = EventRegistrationToken::default();
        let hr = unsafe {
            let f: unsafe extern "system" fn(
                *mut c_void,
                *mut c_void,
                *mut EventRegistrationToken,
            ) -> HResult = self.ptr.vtable_fn(slot);
            f(self.ptr.as_raw(), handler.as_raw(), &mut token)
        };
        hr_ok(hr, label)
    }

    pub(crate) fn on_bytes_received(&self, on_event: impl FnMut(&DownloadOperation) + 'static) -> Result<(), String> {
        self.add_handler(3, IID_BYTES_RECEIVED_CHANGED_HANDLER, "add_BytesReceivedChanged", on_event)
    }

    pub(crate) fn on_state_changed(&self, on_event: impl FnMut(&DownloadOperation) + 'static) -> Result<(), String> {
        self.add_handler(7, IID_DOWNLOAD_STATE_CHANGED_HANDLER, "add_StateChanged", on_event)
    }

    pub(crate) fn uri(&self) -> String {
        let mut out: *mut u16 = ptr::null_mut();
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut *mut u16) -> HResult =
                self.ptr.vtable_fn(9);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 {
            unsafe { take_co_string(out) }
        } else {
            String::new()
        }
    }

    fn read_i64(&self, slot: usize) -> i64 {
        let mut out: i64 = -1;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i64) -> HResult = self.ptr.vtable_fn(slot);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { out } else { -1 }
    }

    /// Negative while the size isn't known.
    pub(crate) fn total_bytes(&self) -> i64 {
        self.read_i64(12)
    }

    pub(crate) fn bytes_received(&self) -> i64 {
        self.read_i64(13)
    }

    fn read_i32(&self, slot: usize) -> i32 {
        let mut out: i32 = 0;
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult = self.ptr.vtable_fn(slot);
            let _ = f(self.ptr.as_raw(), &mut out);
        }
        out
    }

    /// COREWEBVIEW2_DOWNLOAD_STATE.
    pub(crate) fn state(&self) -> i32 {
        self.read_i32(16)
    }

    /// COREWEBVIEW2_DOWNLOAD_INTERRUPT_REASON.
    pub(crate) fn interrupt_reason(&self) -> i32 {
        self.read_i32(17)
    }
}

pub(crate) struct Deferral {
    ptr: ComPtr,
}

impl Deferral {
    pub(crate) fn complete(&self) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void) -> HResult = self.ptr.vtable_fn(3);
            let _ = f(self.ptr.as_raw());
        }
    }
}

pub(crate) struct AcceleratorKeyEvent {
    ptr: ComPtr,
}

impl AcceleratorKeyEvent {
    pub(crate) fn kind(&self) -> i32 {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.ptr.vtable_fn(3);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { out } else { -1 }
    }

    pub(crate) fn virtual_key(&self) -> u32 {
        let mut out: u32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut u32) -> HResult =
                self.ptr.vtable_fn(4);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { out } else { 0 }
    }

    pub(crate) fn lparam(&self) -> i32 {
        let mut out: i32 = 0;
        let hr = unsafe {
            let f: unsafe extern "system" fn(*mut c_void, *mut i32) -> HResult =
                self.ptr.vtable_fn(5);
            f(self.ptr.as_raw(), &mut out)
        };
        if hr >= 0 { out } else { 0 }
    }

    pub(crate) fn set_handled(&self, handled: bool) {
        unsafe {
            let f: unsafe extern "system" fn(*mut c_void, i32) -> HResult = self.ptr.vtable_fn(8);
            let _ = f(self.ptr.as_raw(), i32::from(handled));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn guid_encoding_matches_com_layout() {
        let g = IID_CONTROLLER;
        assert_eq!(g.data1, 0x4d00c0d1);
        assert_eq!(g.data2, 0x9434);
        assert_eq!(g.data3, 0x4eb6);
        assert_eq!(g.data4, [0x80, 0x78, 0x86, 0x97, 0xa5, 0x60, 0x33, 0x4f]);
    }

    #[test]
    fn version_tuple_ordering() {
        assert!(parse_version_tuple("158.0.4370.61") > parse_version_tuple("134.0.3124.93"));
        assert_eq!(parse_version_tuple("not-a-version"), None);
    }
}
