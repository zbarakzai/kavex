#![cfg(any(target_os = "linux", target_os = "freebsd"))]
mod linux;

pub use gpui_wgpu::native_surface;
pub use linux::{current_platform, linux_platform};
