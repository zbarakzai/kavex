//! Live input through a private GPUI window, including the native engine.
//! Use a fresh HERDR_APP_HOME. On Linux use the sandbox display, KAVEX_CEF_DIR
//! and KAVEX_CEF_HELPER_BIN pointing at the freshly built Kavex executable.
use super::*;
use gpui::{
    AppContext, AsyncApp, InputEvent, KeyDownEvent, KeyUpEvent, Keystroke, Modifiers, MouseButton,
    MouseDownEvent, MouseMoveEvent, MouseUpEvent, PinchEvent, ScrollDelta, ScrollWheelEvent, WindowBounds,
    WindowOptions, point, px, size,
};
use std::io::Read;

const MENU: &str = r#"<!doctype html><title>loading</title>
<body style="margin:0;height:1600px"><section id="tools"><canvas width="240" height="180"></canvas></section>
<input id="editor"><input id="next">
<select id="fruit" style="position:absolute;left:270px;top:10px;width:160px;height:36px;font-size:20px">
<option>Apple</option><option>Orange</option><option>Lemon</option><option>Pear</option></select>
<script>
const menu = document.querySelector('canvas'), ctx = menu.getContext('2d')
let open = false, released
menu.onclick = () => { open = true; document.title = 'open' }
menu.ondblclick = () => { document.title = 'double' }
menu.oncontextmenu = e => { e.preventDefault(); document.title = 'context ' + e.button }
menu.onpointermove = e => {
  if (!open) { document.title = 'hover'; return }
  const row = Math.floor(e.offsetY / 30)
  ctx.clearRect(0, 0, 240, 180)
  ctx.fillRect(0, row * 30, 240, 30)
  document.title = 'row ' + row + ' buttons ' + e.buttons
}
menu.onpointerleave = () => {
  ctx.clearRect(0, 0, 240, 180)
  document.title = released === undefined ? 'outside' : 'released ' + released
}
menu.onpointerdown = e => {
  if (open) menu.setPointerCapture(e.pointerId)
}
menu.onpointerup = e => {
  if (e.clientX < 0) released = e.buttons
}
menu.onwheel = e => {
  e.preventDefault()
  if (e.deltaX && e.deltaY) {
    const rounded = n => Math.round(n * 1000) / 1000
    document.title = 'diagonal ' + rounded(e.deltaX) + ' ' + rounded(e.deltaY)
    return
  }
  document.title = e.deltaX ? 'horizontal ' + Math.sign(e.deltaX) :
    'wheel ' + Math.sign(e.deltaY) + ' ' + e.ctrlKey
}
window.onkeydown = e => {
  if (e.key === 'Shift') document.title = 'down ' + e.code + ' ' + e.shiftKey
  if (e.key === 'k' || e.key === 'Escape') {
    e.preventDefault()
    document.title = 'key ' + e.key + ' ' + e.code + (e.ctrlKey ? ' ctrl' : '') + (e.repeat ? ' repeat' : '')
  }
}
window.onkeyup = e => {
  if (e.key === 'Shift') document.title = 'up ' + e.code + ' ' + e.shiftKey
}
document.querySelector('#editor').oninput = e => { document.title = 'text ' + e.target.value }
document.querySelector('#next').oninput = e => { document.title = 'second ' + e.target.value }
document.querySelector('#fruit').onchange = e => { document.title = 'selected ' + e.target.value }
document.addEventListener('focusin', e => { document.title = 'focused ' + e.target.id })
window.onscroll = () => { document.title = 'scroll ' + window.scrollY }
document.title = 'ready'
</script>"#;

async fn expect_title(session: &Arc<Session>, cx: &mut AsyncApp, expected: &str) {
    let start = Instant::now();
    loop {
        let page = session.request("snapshot", json!({})).await.expect("snapshot");
        if page["title"] == expected {
            eprintln!("{expected} observed after {:?}", start.elapsed());
            return;
        }
        assert!(
            start.elapsed() < Duration::from_secs(4),
            "expected {expected:?}, got title {:?}",
            page["title"]
        );
        cx.background_executor().timer(Duration::from_millis(15)).await;
    }
}

// Native <select> popups can receive clicks even when their paint is discarded.
// Compare a strip across the rows away from the text, including the highlight.
#[cfg(target_os = "linux")]
async fn menu_pixels(session: &Session, cx: &mut AsyncApp, matches: impl Fn(&[u8]) -> bool) -> Vec<u8> {
    let start = Instant::now();
    let surface = cef_linux::surface_id(&session.key, false).unwrap();
    loop {
        let (w, h, image) = gpui_linux::native_surface::snapshot_surface_bgra(surface).unwrap();
        let mut strip = Vec::new();
        for y in 52..124 {
            let offset = ((y * h / 320) * w + 395 * w / 480) as usize * 4;
            strip.extend_from_slice(&image[offset..offset + 4]);
        }
        if matches(&strip) {
            return strip;
        }
        assert!(start.elapsed() < Duration::from_secs(4), "native select did not repaint");
        cx.background_executor().timer(Duration::from_millis(20)).await;
    }
}

#[test]
#[ignore = "requires a native browser and an isolated application home"]
fn live_browser_canvas_input() {
    assert!(std::env::var_os("HERDR_APP_HOME").is_some());
    assert!(!crate::mods::app_dir().join("browser").exists(), "use a fresh test home");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let url = format!("http://{address}/");
    let completed = Arc::new(AtomicBool::new(false));
    let stop = completed.clone();
    let server = std::thread::spawn(move || {
        for mut client in listener.incoming().flatten() {
            if stop.load(Relaxed) {
                break;
            }
            // Chromium may open a speculative connection before the request.
            client.set_read_timeout(Some(Duration::from_millis(250))).unwrap();
            let mut buf = [0; 4096];
            if client.read(&mut buf).unwrap_or(0) > 0 {
                let _ = write!(
                    client,
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{MENU}",
                    MENU.len()
                );
            }
        }
    });
    let done = completed.clone();
    gpui_platform::application().run(move |cx| {
        // Match the shell's default focus bindings in this standalone window.
        cx.bind_keys([
            gpui::KeyBinding::new("tab", gpui_shell::root::Tab, Some("Browser")),
            gpui::KeyBinding::new("shift-tab", gpui_shell::root::TabPrev, Some("Browser")),
        ]);
        let session = get(86003, "live-canvas").unwrap();
        session.shown.store(true, Relaxed);
        let window = cx
            .open_window(
                WindowOptions {
                    window_bounds: Some(WindowBounds::Windowed(gpui::Bounds::new(
                        point(px(0.), px(0.)),
                        size(px(480.), px(320.)),
                    ))),
                    show: false,
                    focus: false,
                    titlebar: None,
                    ..Default::default()
                },
                |window, cx| {
                    attach_window(window, cx);
                    cx.new(|cx| surface::Surface::new(session.clone(), false, cx))
                },
            )
            .unwrap();
        #[cfg(windows)]
        assert!(webview2::is_enabled(), "{:?}", webview2::unavailable_reason());
        #[cfg(target_os = "linux")]
        assert!(cef_linux::is_enabled());
        cx.spawn(async move |cx| {
            // Detached task failures must also end the temporary event loop.
            struct Quit(AsyncApp, Arc<Session>);
            impl Drop for Quit {
                fn drop(&mut self) {
                    release(&self.1);
                    shutdown_sync(Duration::from_secs(3));
                    self.0.update(|cx| cx.quit());
                }
            }
            let _quit = Quit(cx.clone(), session.clone());
            cx.update_window(window.into(), |_, window, cx| window.draw(cx).clear(cx)).unwrap();
            session.request("navigate", json!({ "url": url })).await.expect("navigation");
            expect_title(&session, cx, "ready").await;
            cx.update_window(window.into(), |_, window, cx| window.draw(cx).clear(cx)).unwrap();
            let position = point(px(50.), px(15.));
            let button = MouseButton::Left;
            let modifiers = Modifiers::default();
            let send = |cx: &mut AsyncApp, event| {
                cx.update_window(window.into(), |_, window, cx| {
                    window.dispatch_event(event, cx);
                })
                .unwrap();
            };
            let motion = |x, y| {
                MouseMoveEvent { position: point(px(x), px(y)), ..Default::default() }.to_platform_input()
            };
            let down = |position, click_count| {
                MouseDownEvent { position, button, modifiers, click_count, first_mouse: false }
                    .to_platform_input()
            };
            let up = |position, click_count| {
                MouseUpEvent { position, button, modifiers, click_count }.to_platform_input()
            };
            let key = |cx: &mut AsyncApp, key: &str, text: Option<&str>, modifiers| {
                let keystroke = Keystroke { key: key.into(), key_char: text.map(str::to_owned), modifiers };
                send(
                    cx,
                    KeyDownEvent {
                        keystroke: keystroke.clone(),
                        is_held: false,
                        prefer_character_input: false,
                    }
                    .to_platform_input(),
                );
                send(cx, KeyUpEvent { keystroke }.to_platform_input());
            };
            send(cx, motion(50., 15.));
            expect_title(&session, cx, "hover").await;
            send(cx, down(position, 1));
            send(cx, up(position, 1));
            expect_title(&session, cx, "open").await;
            send(cx, down(position, 2));
            send(cx, up(position, 2));
            expect_title(&session, cx, "double").await;
            for y in [45., 75., 105., 135., 105.] {
                send(cx, motion(50., y));
            }
            expect_title(&session, cx, "row 3 buttons 0").await;
            send(cx, motion(-5., 105.));
            expect_title(&session, cx, "outside").await;
            send(cx, motion(50., 105.));
            expect_title(&session, cx, "row 3 buttons 0").await;
            send(
                cx,
                ScrollWheelEvent {
                    position,
                    delta: ScrollDelta::Lines(point(0., -3.)),
                    ..Default::default()
                }
                .to_platform_input(),
            );
            expect_title(&session, cx, "wheel 1 false").await;
            send(
                cx,
                ScrollWheelEvent {
                    position,
                    modifiers: Modifiers::control(),
                    delta: ScrollDelta::Lines(point(0., 3.)),
                    ..Default::default()
                }
                .to_platform_input(),
            );
            expect_title(&session, cx, "wheel -1 true").await;
            send(
                cx,
                ScrollWheelEvent {
                    position,
                    delta: ScrollDelta::Pixels(point(px(-14.), px(0.))),
                    ..Default::default()
                }
                .to_platform_input(),
            );
            expect_title(&session, cx, "horizontal 1").await;
            #[cfg(target_os = "linux")]
            {
                let diagonal = |cx: &mut AsyncApp, x, y| {
                    send(
                        cx,
                        ScrollWheelEvent {
                            position,
                            delta: ScrollDelta::Pixels(point(px(x), px(y))),
                            ..Default::default()
                        }
                        .to_platform_input(),
                    );
                };
                diagonal(cx, -0.25, 0.75);
                expect_title(&session, cx, "diagonal 0.25 -0.75").await;
                // Keep preview zoom at 100% so only the device density changes.
                session
                    .request(
                        "emulation",
                        json!({"enabled":true, "width":480, "height":320, "dpr":2, "scale":1}),
                    )
                    .await
                    .expect("device preview");
                cx.update_window(window.into(), |_, window, cx| window.draw(cx).clear(cx)).unwrap();
                diagonal(cx, -3., 9.);
                expect_title(&session, cx, "diagonal 3 -9").await;
                session.request("emulation", json!({"enabled":false})).await.expect("desktop preview");
                cx.update_window(window.into(), |_, window, cx| window.draw(cx).clear(cx)).unwrap();
                diagonal(cx, -1.5, 0.5);
                expect_title(&session, cx, "diagonal 1.5 -0.5").await;
            }
            send(cx, PinchEvent { position, delta: -0.25, ..Default::default() }.to_platform_input());
            expect_title(&session, cx, "wheel 1 true").await;
            send(cx, down(position, 1));
            let outside = point(px(-20.), px(85.));
            send(
                cx,
                MouseMoveEvent { position: outside, pressed_button: Some(button), ..Default::default() }
                    .to_platform_input(),
            );
            send(cx, up(outside, 1));
            expect_title(&session, cx, "released 0").await;
            send(cx, motion(50., 75.));
            expect_title(&session, cx, "row 2 buttons 0").await;
            let position = point(px(50.), px(75.));
            send(
                cx,
                MouseDownEvent {
                    position,
                    button: MouseButton::Right,
                    modifiers,
                    click_count: 1,
                    first_mouse: false,
                }
                .to_platform_input(),
            );
            send(
                cx,
                MouseUpEvent { position, button: MouseButton::Right, modifiers, click_count: 1 }
                    .to_platform_input(),
            );
            expect_title(&session, cx, "context 2").await;
            #[cfg(windows)]
            {
                key(cx, "k", None, Modifiers::control());
                expect_title(&session, cx, "key k KeyK ctrl").await;
                key(cx, "escape", None, modifiers);
                expect_title(&session, cx, "key Escape Escape").await;
                let field = point(px(25.), px(193.));
                send(cx, motion(25., 193.));
                send(cx, down(field, 1));
                send(cx, up(field, 1));
                expect_title(&session, cx, "focused editor").await;
                key(cx, "tab", None, modifiers);
                expect_title(&session, cx, "focused next").await;
                key(cx, "tab", None, Modifiers::shift());
                expect_title(&session, cx, "focused editor").await;
            }
            #[cfg(target_os = "linux")]
            {
                let change = |modifiers| {
                    gpui::ModifiersChangedEvent { modifiers, capslock: Default::default() }
                        .to_platform_input()
                };
                gpui_linux::with_xkb_keycode(62, || send(cx, change(Modifiers::shift())));
                expect_title(&session, cx, "down ShiftRight true").await;
                send(cx, change(Modifiers::default()));
                expect_title(&session, cx, "up ShiftRight false").await;
                let k = Keystroke { key: "k".into(), key_char: Some("k".into()), modifiers };
                let press = |is_held| {
                    KeyDownEvent { keystroke: k.clone(), is_held, prefer_character_input: false }
                        .to_platform_input()
                };
                gpui_linux::with_xkb_keycode(45, || send(cx, press(false)));
                expect_title(&session, cx, "key k KeyK").await;
                gpui_linux::with_xkb_keycode(45, || send(cx, press(true)));
                expect_title(&session, cx, "key k KeyK repeat").await;
                gpui_linux::with_xkb_keycode(45, || {
                    send(cx, KeyUpEvent { keystroke: k }.to_platform_input())
                });
                gpui_linux::with_xkb_keycode(45, || key(cx, "k", None, Modifiers::control()));
                expect_title(&session, cx, "key k KeyK ctrl").await;
                gpui_linux::with_xkb_keycode(9, || key(cx, "escape", None, modifiers));
                expect_title(&session, cx, "key Escape Escape").await;
                let position = point(px(25.), px(193.));
                send(cx, motion(25., 193.));
                send(cx, down(position, 1));
                send(cx, up(position, 1));
                gpui_linux::with_xkb_keycode(38, || key(cx, "a", Some("a"), modifiers));
                gpui_linux::with_xkb_keycode(45, || key(cx, "k", Some("k"), modifiers));
                gpui_linux::with_xkb_keycode(56, || key(cx, "b", Some("B"), Modifiers::shift()));
                expect_title(&session, cx, "text aB").await;
                gpui_linux::with_xkb_keycode(23, || key(cx, "tab", None, modifiers));
                expect_title(&session, cx, "focused next").await;
                gpui_linux::with_xkb_keycode(54, || key(cx, "c", Some("c"), modifiers));
                expect_title(&session, cx, "second c").await;
                gpui_linux::with_xkb_keycode(23, || key(cx, "tab", None, Modifiers::shift()));
                expect_title(&session, cx, "focused editor").await;
                // Open a native menu immediately after scrolling the canvas.
                // A delayed wheel-end at the old coordinates used to dismiss it.
                let wheel_point = point(px(50.), px(75.));
                send(cx, motion(50., 75.));
                send(
                    cx,
                    ScrollWheelEvent {
                        position: wheel_point,
                        delta: ScrollDelta::Pixels(point(px(0.), px(-14.))),
                        ..Default::default()
                    }
                    .to_platform_input(),
                );
                expect_title(&session, cx, "wheel 1 false").await;
                let closed = menu_pixels(&session, cx, |_| true).await;
                let select = point(px(305.), px(25.));
                send(cx, motion(305., 25.));
                send(cx, down(select, 1));
                send(cx, up(select, 1));
                let opened = menu_pixels(&session, cx, |pixels| pixels != closed).await;
                send(cx, motion(305., 84.));
                menu_pixels(&session, cx, |pixels| pixels != opened && pixels != closed).await;
                // Cross Chromium's 500 ms wheel-transaction timeout before clicking.
                cx.background_executor().timer(Duration::from_millis(650)).await;
                let option = point(px(305.), px(84.));
                send(cx, down(option, 1));
                send(cx, up(option, 1));
                expect_title(&session, cx, "selected Orange").await;
                menu_pixels(&session, cx, |pixels| pixels == closed).await;
                send(cx, motion(305., 25.));
                send(cx, down(select, 1));
                send(cx, up(select, 1));
                // The mouse can stop on Apple before the new popup exists.
                // The first row should light up even though Orange is selected.
                send(cx, motion(305., 60.));
                menu_pixels(&session, cx, |pixels| pixels == opened).await;
                // A hidden test window need not be active, so GPUI can omit
                // its blur callback. Exercise the same OSR focus transition.
                cef_linux::set_focus(&session, false, false);
                menu_pixels(&session, cx, |pixels| pixels == closed).await;
                // Refocus the page for keyboard annotation.
                let blank = point(px(370.), px(160.));
                send(cx, motion(370., 160.));
                send(cx, down(blank, 1));
                send(cx, up(blank, 1));
                gpui_linux::with_xkb_keycode(50, || send(cx, change(Modifiers::shift())));
                expect_title(&session, cx, "down ShiftLeft true").await;
            }
            session.request("inspect", json!({"enabled":true})).await.expect("Design mode");
            assert!(session.inspecting());
            #[cfg(target_os = "linux")]
            {
                // Switching modes while a shortcut is held releases the page's modifiers.
                cx.update_window(window.into(), |_, window, cx| window.draw(cx).clear(cx)).unwrap();
                expect_title(&session, cx, "up ShiftLeft false").await;
                send(cx, gpui::ModifiersChangedEvent::default().to_platform_input());
            }
            let clip = session
                .request(
                    "screenshot",
                    json!({
                        "rect": {"x": 10, "y": 30, "width": 180, "height": 30}
                    }),
                )
                .await
                .expect("capture a single row");
            let width = clip["width"].as_f64().unwrap();
            let height = clip["height"].as_f64().unwrap();
            assert!((width / height - 6.).abs() < 0.2, "unexpected row crop {clip}");
            send(cx, motion(50., 65.));
            key(cx, "up", None, modifiers);
            key(cx, "enter", None, Modifiers::shift());
            let start = Instant::now();
            let pick = loop {
                if let Ok(event) = session.events.1.try_recv() {
                    if event["event"] != "selection" || event["data"]["kind"] != "pick" {
                        continue;
                    }
                    assert_eq!(event["data"]["element"]["tag"], "section", "{event}");
                    assert_eq!(event["data"]["modifiers"]["shift"], true, "{event}");
                    break event["data"].clone();
                }
                assert!(start.elapsed() < Duration::from_secs(4), "missing keyboard annotation");
                cx.background_executor().timer(Duration::from_millis(20)).await;
            };
            session
                .request(
                    "annotations",
                    json!({
                        "url": url,
                        "pins": [{
                            "id": "note", "number": 1, "kind": "element",
                            "selector": pick["element"]["selector"],
                            "selectionId": pick["id"], "rect": pick["element"]["rect"]
                        }],
                        "selected": []
                    }),
                )
                .await
                .expect("attach note");
            for scrolled in [false, true] {
                if scrolled {
                    send(
                        cx,
                        ScrollWheelEvent {
                            position: point(px(350.), px(165.)),
                            delta: ScrollDelta::Lines(point(0., -3.)),
                            ..Default::default()
                        }
                        .to_platform_input(),
                    );
                }
                let start = Instant::now();
                loop {
                    let page = session.request("snapshot", json!({})).await.unwrap();
                    let offset = page["title"]
                        .as_str()
                        .and_then(|s| s.strip_prefix("scroll "))
                        .and_then(|s| s.parse::<f32>().ok())
                        .unwrap_or_default();
                    let pin = session.highlight.lock().unwrap().first_pin_y();
                    if (offset > 0.) == scrolled && pin.is_some_and(|y| (y + offset).abs() < 1.) {
                        break;
                    }
                    assert!(start.elapsed() < Duration::from_secs(4), "scroll={offset} pin={pin:?}, {page}");
                    cx.background_executor().timer(Duration::from_millis(25)).await;
                }
            }
            done.store(true, Relaxed);
        })
        .detach();
    });
    let succeeded = completed.swap(true, Relaxed);
    let _ = std::net::TcpStream::connect(address);
    server.join().unwrap();
    assert!(succeeded);
}
