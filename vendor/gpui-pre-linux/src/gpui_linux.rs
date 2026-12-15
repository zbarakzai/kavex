#![cfg(any(target_os = "linux", target_os = "freebsd"))]
mod linux;

pub use gpui_wgpu::native_surface;
pub use linux::{current_platform, linux_platform};

thread_local! {
    static XKB_KEYCODE: std::cell::Cell<Option<u32>> = const { std::cell::Cell::new(None) };
}

/// Native key position for embedded views during a synchronous key callback.
/// GPUI's logical keystroke alone cannot distinguish different keyboard layouts.
pub fn current_xkb_keycode() -> Option<u32> {
    XKB_KEYCODE.get()
}

#[doc(hidden)]
pub fn with_xkb_keycode<T>(code: u32, dispatch: impl FnOnce() -> T) -> T {
    let previous = XKB_KEYCODE.replace(Some(code));
    let _restore = gpui_util::defer(|| XKB_KEYCODE.set(previous));
    dispatch()
}
