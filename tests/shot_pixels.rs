//! Real GPU readback, not a mocked image. Linux CI uses Vulkan software rendering.
use gpui::{prelude::*, *};

struct Scene;
impl Render for Scene {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        div()
            .size_full()
            .bg(rgb(0x123456))
            .child(
                div()
                    .absolute()
                    .left(px(4.))
                    .top(px(4.))
                    .size(px(16.))
                    .bg(rgb(0xff0000)),
            )
            .child(
                div()
                    .absolute()
                    .left(px(24.))
                    .top(px(4.))
                    .size(px(16.))
                    .bg(rgb(0x00ff00)),
            )
            .child(
                div()
                    .absolute()
                    .left(px(44.))
                    .top(px(4.))
                    .size(px(16.))
                    .bg(rgb(0x0000ff)),
            )
            .child(
                div()
                    .absolute()
                    .left(px(64.))
                    .top(px(4.))
                    .size(px(16.))
                    .bg(rgb(0x808080)),
            )
            // Later paint must win over the red square.
            .child(
                div()
                    .absolute()
                    .left(px(8.))
                    .top(px(8.))
                    .size(px(4.))
                    .bg(rgb(0xf08020)),
            )
    }
}

fn check(window: &mut Window, cx: &mut App) {
    let _ = window.draw(cx);
    let image = window.render_to_image().expect("real GPU screenshot");
    let scale = window.scale_factor();
    let viewport = window.viewport_size();
    assert_eq!(
        image.dimensions(),
        (
            (f32::from(viewport.width) * scale).round() as u32,
            (f32::from(viewport.height) * scale).round() as u32,
        )
    );
    for (x, y, expected) in [
        (2., 2., [0x12, 0x34, 0x56, 255]),
        (6., 6., [255, 0, 0, 255]),
        (26., 6., [0, 255, 0, 255]),
        (46., 6., [0, 0, 255, 255]),
        (66., 6., [128, 128, 128, 255]),
        (10., 10., [240, 128, 32, 255]),
        (100., 40., [0x12, 0x34, 0x56, 255]),
    ] {
        assert_eq!(
            image.get_pixel((x * scale) as u32, (y * scale) as u32).0,
            expected,
            "pixel ({x}, {y}) at scale {scale}"
        );
    }
    // Capture must not consume the frame or change the next result.
    assert_eq!(image, window.render_to_image().unwrap());
    println!(
        "shot pixel test passed: {}x{}, scale {scale}",
        image.width(),
        image.height()
    );
}

#[cfg(not(windows))]
fn headless() {
    let mut cx = HeadlessAppContext::with_platform(
        gpui_platform::current_platform(true).text_system(),
        std::sync::Arc::new(()),
        gpui_platform::current_headless_renderer,
    );
    // TestPlatform uses 2x HiDPI; these physical widths force row padding.
    for width in [129., 131.] {
        let window = cx
            .open_window(size(px(width), px(54.)), |_, cx| cx.new(|_| Scene))
            .unwrap();
        cx.update_window(window.into(), |_, window, cx| check(window, cx))
            .unwrap();
    }
}

fn native() {
    gpui_platform::application().run(|cx| {
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        point(px(0.), px(0.)),
                        size(px(259.), px(107.)),
                    ))),
                    show: false,
                    focus: false,
                    titlebar: None,
                    ..Default::default()
                },
                |_, cx| cx.new(|_| Scene),
            )
            .unwrap();
        cx.spawn(async move |cx| {
            cx.update_window(window.into(), |_, window, cx| {
                check(window, cx);
                #[cfg(target_os = "macos")]
                check_macos_webview_focus_guards(window);
            })
            .unwrap();
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
}

#[cfg(target_os = "macos")]
fn check_macos_webview_focus_guards(window: &mut Window) {
    use gpui_macos::webview::{
        NativeWebView, host_is_first_responder, host_ns_view, return_focus_to_host,
    };

    let host = host_ns_view(window).expect("GPUIView NSView pointer");
    assert!(
        host_is_first_responder(host),
        "GPUIView should start as firstResponder"
    );

    let wv1 = NativeWebView::new(9001, host, "", true).expect("create wv1");
    assert!(
        host_is_first_responder(host),
        "creating hidden WKWebView must not steal firstResponder"
    );
    assert!(
        !wv1.focus(),
        "focus() on a hidden WKWebView must be rejected"
    );
    assert!(host_is_first_responder(host));

    // Showing the webview must not steal focus, and unsolicited raw focus
    // attempts (JS el.focus(), autofocus, Design Mode forwarded mouseDown)
    // must be blocked while unauthorized.
    let rect = (10.0, 10.0, 200.0, 200.0);
    wv1.set_layout(rect, rect, true);
    assert!(host_is_first_responder(host));
    assert!(
        !wv1.request_raw_first_responder(),
        "unauthorized visible WKWebView must not steal firstResponder"
    );
    assert!(host_is_first_responder(host));

    // Authorized focus on a visible webview succeeds.
    assert!(wv1.focus(), "authorized focus on visible WKWebView should succeed");
    assert!(wv1.owns_focus());
    assert!(!host_is_first_responder(host));

    // Hiding via set_visible(false) must return firstResponder to GPUIView
    // (never stranding it on NSWindow or the hidden webview).
    wv1.set_visible(false);
    assert!(!wv1.owns_focus());
    assert!(
        host_is_first_responder(host),
        "set_visible(false) must return firstResponder to GPUIView"
    );
    assert!(
        !wv1.request_raw_first_responder(),
        "hidden WKWebView must not reclaim firstResponder"
    );
    assert!(host_is_first_responder(host));

    // Hiding via set_layout(..., false) must also return firstResponder to GPUIView.
    wv1.set_layout(rect, rect, true);
    assert!(wv1.focus());
    assert!(wv1.owns_focus());
    wv1.set_layout(rect, rect, false);
    assert!(!wv1.owns_focus());
    assert!(
        host_is_first_responder(host),
        "set_layout(..., false) must return firstResponder to GPUIView"
    );

    // unfocus() (used when entering Design Mode) returns firstResponder to GPUIView
    // and blocks raw WebKit mouseDown focus steals while Space-browsing.
    wv1.set_layout(rect, rect, true);
    assert!(wv1.focus());
    assert!(wv1.owns_focus());
    wv1.unfocus();
    assert!(!wv1.owns_focus());
    assert!(host_is_first_responder(host));
    assert!(
        !wv1.request_raw_first_responder(),
        "after unfocus(), unsolicited WKWebView focus must stay blocked"
    );
    assert!(host_is_first_responder(host));

    // return_focus_to_host must revoke authorization so a later unsolicited
    // focus attempt from the visible page cannot steal focus back.
    wv1.set_layout(rect, rect, true);
    assert!(wv1.focus());
    return_focus_to_host(host);
    assert!(host_is_first_responder(host));
    assert!(
        !wv1.request_raw_first_responder(),
        "after return_focus_to_host, unsolicited WKWebView focus must stay blocked"
    );
    assert!(host_is_first_responder(host));

    // Focusing a second webview revokes authorization on the first without
    // disturbing the second when the first attempts an unsolicited steal.
    let wv2 = NativeWebView::new(9002, host, "", true).expect("create wv2");
    wv2.set_layout(rect, rect, true);
    assert!(wv1.focus());
    assert!(wv2.focus());
    assert!(wv2.owns_focus());
    assert!(!wv1.owns_focus());
    assert!(
        !wv1.request_raw_first_responder(),
        "focusing wv2 must revoke authorization on wv1"
    );
    assert!(wv2.owns_focus());

    // Forwarding pointer/wheel events with no matching current mouse event
    // must return false safely rather than throwing an AppKit NSException.
    assert!(!gpui_macos::webview::forward_event_for_tab(
        9001,
        "down",
        Some(MouseButton::Left),
    ));
    assert!(!gpui_macos::webview::forward_event_for_tab(9001, "wheel", None));

    // Dropping a focused webview must return firstResponder to GPUIView,
    // never stranding it on NSWindow.
    drop(wv2);
    assert!(
        host_is_first_responder(host),
        "dropping focused WKWebView must return firstResponder to GPUIView"
    );
    drop(wv1);
    assert!(host_is_first_responder(host));
    println!("macos webview focus responder tests passed");
}

#[cfg(target_os = "macos")]
fn macos_webview_focus_guards() {
    gpui_platform::application().run(|cx| {
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        point(px(0.), px(0.)),
                        size(px(480.), px(320.)),
                    ))),
                    show: false,
                    focus: false,
                    titlebar: None,
                    ..Default::default()
                },
                |_, cx| cx.new(|_| Scene),
            )
            .expect("open hidden GPUIWindow");

        cx.spawn(async move |cx| {
            cx.update_window(window.into(), |_, window, _| {
                check_macos_webview_focus_guards(window);
            })
            .expect("window update");
            cx.update(|cx| cx.quit());
        })
        .detach();
    });
}

fn main() {
    // This opt-in Windows test samples only two pixels inside its own test
    // windows. Run on an unobscured desktop with DirectComposition enabled.
    #[cfg(windows)]
    if std::env::var_os("KAVEX_TEST_NATIVE_CUTOUT").is_some() {
        return windows_cutout::check();
    }
    #[cfg(not(windows))]
    if std::env::var_os("HERDR_SHOT_NATIVE_TEST").is_none() {
        headless();
        #[cfg(target_os = "macos")]
        macos_webview_focus_guards();
        return;
    }
    native();
}

#[cfg(windows)]
mod windows_cutout {
    use super::*;
    use raw_window_handle::{HasWindowHandle, RawWindowHandle};
    use windows_sys::Win32::{
        Foundation::{HWND, POINT},
        Graphics::Gdi::{ClientToScreen, GetDC, GetPixel, ReleaseDC},
        UI::WindowsAndMessaging::{HWND_TOPMOST, SWP_NOACTIVATE, SWP_SHOWWINDOW, SetWindowPos},
    };

    struct Cutout(bool);

    impl Render for Cutout {
        fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
            div()
                .size_full()
                .bg(rgb(if self.0 { 0x123456 } else { 0xff00ff }))
                .child(
                    canvas(|_, _, _| {}, {
                        let cutout = self.0;
                        move |_, _, window, _| {
                            if cutout {
                                // Exactly the frame Kavex presents when a native surface
                                // has no pixels yet, or has already been detached.
                                window.paint_native_surface(Bounds::new(
                                    point(px(16.), px(16.)),
                                    size(px(64.), px(64.)),
                                ));
                            }
                        }
                    })
                    .size_full(),
                )
        }
    }

    pub fn check() {
        let passed = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let result = passed.clone();
        gpui_platform::application().run(move |cx| {
            let open = |cx: &mut App, cutout| {
                cx.open_window(
                    WindowOptions {
                        window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                            point(px(88.), px(88.)),
                            size(px(112.), px(112.)),
                        ))),
                        focus: false,
                        titlebar: None,
                        show: false,
                        ..Default::default()
                    },
                    |_, cx| cx.new(|_| Cutout(cutout)),
                )
                .unwrap()
            };
            let under = open(cx, false);
            let over = open(cx, true);
            cx.spawn(async move |cx| {
                for win in [under, over] {
                    cx.update_window(win.into(), |_, window, cx| {
                        let hwnd = hwnd(window);
                        assert_ne!(
                            unsafe {
                                SetWindowPos(
                                    hwnd,
                                    HWND_TOPMOST,
                                    88,
                                    88,
                                    180,
                                    180,
                                    SWP_NOACTIVATE | SWP_SHOWWINDOW,
                                )
                            },
                            0
                        );
                        let _ = window.draw(cx);
                    })
                    .unwrap();
                }
                let mut pixels = (u32::MAX, u32::MAX);
                for _ in 0..50 {
                    cx.background_executor()
                        .timer(std::time::Duration::from_millis(20))
                        .await;
                    pixels = over
                        .update(cx, |_, window, _| (pixel(window, 8.), pixel(window, 40.)))
                        .unwrap();
                    if pixels == (0x563412, 0xffffff) {
                        break;
                    }
                }
                println!("Native window pixels (chrome, empty surface): {pixels:06x?}");
                result.store(
                    pixels == (0x563412, 0xffffff),
                    std::sync::atomic::Ordering::Relaxed,
                );
                cx.update(|cx| cx.quit());
            })
            .detach();
        });
        assert!(
            passed.load(std::sync::atomic::Ordering::Relaxed),
            "empty native surface must not show the magenta window behind it"
        );
    }

    fn hwnd(window: &Window) -> HWND {
        let RawWindowHandle::Win32(handle) =
            HasWindowHandle::window_handle(window).unwrap().as_raw()
        else {
            unreachable!();
        };
        handle.hwnd.get() as HWND
    }

    fn pixel(window: &Window, at: f32) -> u32 {
        let px = (at * window.scale_factor()).round() as i32;
        let mut point = POINT { x: px, y: px };
        unsafe {
            assert_ne!(ClientToScreen(hwnd(window), &mut point), 0);
            let desktop = std::ptr::null_mut();
            let dc = GetDC(desktop);
            assert!(!dc.is_null());
            let value = GetPixel(dc, point.x, point.y);
            ReleaseDC(desktop, dc);
            value
        }
    }
}
