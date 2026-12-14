//! Real GPU readback, not a mocked image. Linux CI uses Vulkan software rendering.
use gpui::{prelude::*, *};

struct Scene;
impl Render for Scene {
    fn render(&mut self, _: &mut Window, _: &mut Context<Self>) -> impl IntoElement {
        let root = div()
            .id("shot-scene")
            .size_full()
            .bg(rgb(0x123456));
        #[cfg(target_os = "macos")]
        let root = root.on_mouse_down(MouseButton::Left, |ev, _, _| {
            let sent = gpui_macos::webview::forward_event_for_tab(9010, "down", Some(ev.button), false);
            eprintln!("[DEBUG-86] sent down={sent}");
        }).on_mouse_up(MouseButton::Left, |ev, _, _| {
            let sent = gpui_macos::webview::forward_event_for_tab(9010, "up", Some(ev.button), false);
            eprintln!("[DEBUG-86] sent up={sent}");
        }).on_mouse_move(|ev, _, _| {
            eprintln!("[DEBUG-86] GPUI move {:?}", ev.position);
            gpui_macos::webview::forward_event_for_tab(9010, "move", ev.pressed_button, false);
        }).on_hover(|inside, _, _| {
            if !inside {
                gpui_macos::webview::forward_event_for_tab(9010, "leave", None, false);
            }
        }).on_pinch(|_, _, cx| {
            if gpui_macos::webview::forward_event_for_tab(9010, "magnify", None, false) {
                cx.stop_propagation();
            }
        });
        root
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
        #[cfg(target_os = "macos")]
        cx.activate(true);
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(Bounds::new(
                        point(px(0.), px(0.)),
                        size(px(480.), px(320.)),
                    ))),
                    // WebKit throttles input processing when the window is occluded.
                    show: cfg!(target_os = "macos"),
                    focus: cfg!(target_os = "macos"),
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
            #[cfg(target_os = "macos")]
            check_macos_webview_gestures_and_shortcuts(window.into(), cx).await;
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
        false,
    ));
    assert!(!gpui_macos::webview::forward_event_for_tab(9001, "wheel", None, false));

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
async fn eval_webview_js(wv: &gpui_macos::webview::NativeWebView, script: &str) -> String {
    let (tx, rx) = async_channel::bounded(1);
    wv.eval_js_string(script, move |res| {
        let _ = tx.try_send(res);
    });
    rx.recv()
        .await
        .expect("eval_js channel")
        .expect("eval_js result")
}

#[cfg(target_os = "macos")]
async fn check_macos_webview_gestures_and_shortcuts(
    window: AnyWindowHandle,
    cx: &mut AsyncApp,
) {
    use gpui_macos::webview::NativeWebView;
    use std::time::Duration;

    gpui_macos::webview::set_callbacks(|_| {}, |_, _| true);
    let (host, wv) = cx
        .update_window(window, |_, window, cx| {
            // Paint one frame on the test window so Scene's GPUI hitbox and
            // on_pinch listener are active before dispatching AppKit magnifyWithEvent:.
            let _ = window.draw(cx);
            let host = gpui_macos::webview::host_ns_view(window).expect("GPUIView NSView pointer");
            let wv = NativeWebView::new(9010, host, "", true).expect("create gesture test webview");
            let rect = (0.0, 0.0, 480.0, 320.0);
            wv.set_layout(rect, rect, true);
            assert!(
                wv.allows_magnification(),
                "KavexWKWebView must enable native allowsMagnification for trackpad pinch gestures"
            );
            assert!(wv.focus(), "focus gesture test webview");
            wv.load_html(
                r#"<!doctype html><html><body style="margin:0;width:2000px;height:2000px"><script>
                window.__wheel = [];
                window.__row = 'none';
                window.__trace = [];
                for (const type of ['mousedown','mouseup','click','mousemove', 'pointermove', 'mouseover', 'mouseout', 'gesturestart', 'gesturechange', 'gestureend'])
                    window.addEventListener(type, e => window.__trace.push([type, e.clientX, e.clientY, e.target.tagName]));
                document.addEventListener('DOMContentLoaded', () => {
                  const menu = document.querySelector('canvas');
                  const ctx = menu.getContext('2d');
                  menu.onclick = () => { window.__row = 'open' };
                  menu.onpointermove = e => {
                    window.__row = String(Math.floor(e.offsetY / 30));
                    ctx.clearRect(0, 0, 300, 180);
                    ctx.fillRect(0, Number(window.__row) * 30, 300, 30);
                  };
                  menu.onpointerleave = () => { window.__row = 'outside' };
                });
                window.__keys = [];
                window.__preventWheel = true;
                window.__preventKeys = true;
                window.addEventListener('wheel', (e) => {
                  window.__wheel.push({ ctrl: e.ctrlKey, dy: e.deltaY, dx: e.deltaX });
                  if (window.__preventWheel) e.preventDefault();
                }, { passive: false });
                window.addEventListener('keydown', (e) => {
                  window.__keys.push({ key: e.key, meta: e.metaKey, shift: e.shiftKey });
                  if (window.__preventKeys) e.preventDefault();
                });
                </script><canvas width="300" height="180"></canvas></body></html>"#,
            );
            (host, wv)
        })
        .expect("setup gesture webview");

    // Wait for HTML document and script listeners to load.
    let mut loaded = false;
    for _ in 0..40 {
        cx.background_executor().timer(Duration::from_millis(50)).await;
        let ready = eval_webview_js(&wv, "document.querySelector('canvas')?.onpointermove ? 'yes' : 'no'").await;
        if ready == "yes" {
            loaded = true;
            break;
        }
    }
    assert!(loaded, "gesture test webview HTML should finish loading");

    wv.send_test_mouse("down", 65., 15.);
    wv.send_test_mouse("up", 65., 15.);
    let mut failures = vec![];
    for (positions, expected) in [
        (&[][..], "open"),
        (&[45.][..], "1"),
        (&[75., 105., 135., 105.][..], "3"),
        (&[-10.][..], "outside"),
        (&[105.][..], "3"),
    ] {
        for &y in positions {
            wv.send_test_mouse("move", 65., y);
        }
        let mut row = String::new();
        for _ in 0..40 {
            cx.background_executor().timer(Duration::from_millis(25)).await;
            row = eval_webview_js(&wv, "window.__row").await;
            if row == expected { break; }
        }
        eprintln!("[DEBUG-86] {row} expected {expected}, {}", eval_webview_js(&wv, "JSON.stringify([innerWidth, innerHeight, document.visibilityState, window.__trace])").await);
        if row != expected { failures.push((row,expected)); }
    }
    if !failures.is_empty() {
        wv.send_test_mouse("probe", 65., 105.);
        cx.background_executor().timer(Duration::from_millis(250)).await;
        eprintln!("[DEBUG-86] probe trace {}",eval_webview_js(&wv, "JSON.stringify(window.__trace)").await);
        wv.send_test_mouse("down", 65., 15.);
        wv.send_test_mouse("drag", 65., 65.);
        wv.send_test_mouse("up", 65., 65.);
        cx.background_executor().timer(Duration::from_millis(200)).await;
        eprintln!("[DEBUG-86] drag trace {}",eval_webview_js(&wv, "JSON.stringify(window.__trace)").await);
    }

    // 1. Trackpad pinch-to-zoom through GPUIView -> GPUI PinchEvent -> KavexWKWebView
    //    on a canvas calling wheel.preventDefault(): must deliver ctrlKey wheel zoom
    //    without double-magnifying the webview itself.
    assert!(wv.send_test_magnify(true, 0.3));
    assert!(wv.send_test_magnify(true, -0.2));
    cx.background_executor().timer(Duration::from_millis(250)).await;
    let wheel_json = eval_webview_js(&wv, "JSON.stringify(window.__wheel)").await;
    eprintln!("[DEBUG-86] pinch trace {} mag={}",eval_webview_js(&wv, "JSON.stringify(window.__trace)").await,wv.magnification());
    let wheels: serde_json::Value = serde_json::from_str(&wheel_json).expect("parse wheel events");
    let arr = wheels.as_array().expect("wheel array");
    assert!(
        arr.iter().any(|e| e["ctrl"] == true && e["dy"].as_f64().unwrap_or(0.0) < 0.0),
        "pinch-in must deliver wheel(ctrlKey=true, deltaY<0) to canvas; got {wheel_json}"
    );
    assert!(
        arr.iter().any(|e| e["ctrl"] == true && e["dy"].as_f64().unwrap_or(0.0) > 0.0),
        "pinch-out must deliver wheel(ctrlKey=true, deltaY>0) to canvas; got {wheel_json}"
    );
    assert!(
        (wv.magnification() - 1.0).abs() < 0.01,
        "canvas preventDefault() must prevent native page double-magnification; got {}",
        wv.magnification()
    );

    // 2. Trackpad pinch on a regular webpage (no preventDefault): native WKWebView magnification zooms.
    let _ = eval_webview_js(&wv, "window.__preventWheel = false; window.__wheel = []; 'ok'").await;
    assert!(wv.send_test_magnify(true, 0.25));
    cx.background_executor().timer(Duration::from_millis(250)).await;
    assert!(
        wv.magnification() > 1.1,
        "unprevented trackpad pinch must zoom regular webpage natively; got {}",
        wv.magnification()
    );

    // 3. Canvas shortcuts via performKeyEquivalent: must reach WebContent FIRST.
    for (key, shift) in [
        ("=", false),
        ("-", false),
        ("0", false),
        ("1", false),
        ("k", false),
        ("/", false),
        ("d", false),
        ("g", false),
    ] {
        assert!(
            wv.send_test_key_equivalent(key, true, shift, false, false),
            "performKeyEquivalent should accept Cmd+{key}"
        );
    }
    cx.background_executor().timer(Duration::from_millis(250)).await;
    let keys_json = eval_webview_js(&wv, "JSON.stringify(window.__keys)").await;
    let keys: serde_json::Value = serde_json::from_str(&keys_json).expect("parse key events");
    let key_names: Vec<String> = keys
        .as_array()
        .expect("keys array")
        .iter()
        .filter_map(|e| e["key"].as_str().map(str::to_owned))
        .collect();
    for expected in ["=", "-", "0", "1", "k", "/", "d", "g"] {
        assert!(
            key_names.iter().any(|k| k == expected),
            "canvas must receive Cmd+{expected} before any fallback; got {keys_json}"
        );
    }
    assert!(
        (wv.page_zoom() - 1.0).abs() < 0.01,
        "prevented canvas Cmd+/-/0 must not alter WKWebView pageZoom; got {}",
        wv.page_zoom()
    );

    // 4. Unhandled browser zoom shortcuts (WebKit2 re-dispatch to keyDown:) zoom pageZoom
    //    and Cmd+0 resets BOTH pageZoom and trackpad magnification back to 1.0.
    wv.send_test_key_down("=", true, false, false, false);
    assert!(
        wv.page_zoom() > 1.05,
        "unhandled Cmd+= must zoom WKWebView pageZoom in; got {}",
        wv.page_zoom()
    );
    let zoomed_in = wv.page_zoom();
    wv.send_test_key_down("-", true, false, false, false);
    assert!(
        wv.page_zoom() < zoomed_in,
        "unhandled Cmd+- must zoom WKWebView pageZoom out"
    );
    wv.send_test_key_down("=", true, false, false, false);
    wv.send_test_key_down("0", true, false, false, false);
    assert!(
        (wv.page_zoom() - 1.0).abs() < 0.01,
        "unhandled Cmd+0 must reset pageZoom to 1.0; got {}",
        wv.page_zoom()
    );
    assert!(
        (wv.magnification() - 1.0).abs() < 0.01,
        "unhandled Cmd+0 must reset magnification to 1.0; got {}",
        wv.magnification()
    );

    drop(wv);
    assert!(failures.is_empty(), "canvas menu {failures:?}");
    assert!(
        gpui_macos::webview::host_is_first_responder(host),
        "dropping test webview returns focus to GPUIView"
    );
    println!("macos webview trackpad gesture and shortcut tests passed");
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
            check_macos_webview_gestures_and_shortcuts(window.into(), cx).await;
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
