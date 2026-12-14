//! Live input through a private GPUI window, including the native engine.
//! Use a fresh HERDR_APP_HOME. On Linux use the sandbox display, KAVEX_CEF_DIR
//! and KAVEX_CEF_HELPER_BIN pointing at the freshly built Kavex executable.
use super::*;
use gpui::{AppContext, AsyncApp, InputEvent, KeyDownEvent, KeyUpEvent, Keystroke, Modifiers, MouseButton, MouseDownEvent, MouseMoveEvent,
    MouseUpEvent, ScrollDelta, ScrollWheelEvent, WindowBounds, WindowOptions, point, px, size};
use std::io::Read;

const MENU: &str = r#"<!doctype html><title>loading</title>
<body style="margin:0"><section id="tools"><canvas width="240" height="180"></canvas></section>
<input id="editor">
<script>
const menu = document.querySelector('canvas'), ctx = menu.getContext('2d')
let open = false
menu.onclick = () => { open = true; document.title = 'open' }
menu.ondblclick = () => { document.title = 'double' }
menu.onpointermove = e => {
  if (!open) { document.title = 'hover'; return }
  const row = Math.floor(e.offsetY / 30)
  ctx.clearRect(0, 0, 240, 180)
  ctx.fillRect(0, row * 30, 240, 30)
  document.title = 'row ' + row + ' buttons ' + e.buttons
}
menu.onpointerleave = () => { document.title = 'outside' }
menu.onwheel = e => {
  e.preventDefault()
  document.title = 'wheel ' + Math.sign(e.deltaY) + ' ' + e.ctrlKey
}
window.onkeydown = e => {
  if (e.key === 'k' || e.key === 'Escape') {
    e.preventDefault()
    document.title = 'key ' + e.key + ' ' + e.code
  }
}
document.querySelector('input').oninput = e => { document.title = 'text ' + e.target.value }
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
        assert!(start.elapsed() < Duration::from_secs(4), "expected {expected}, got {page}, inputs {:?}",session.inputs.lock().unwrap());
        cx.background_executor().timer(Duration::from_millis(15)).await;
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
            if stop.load(Relaxed) { break; }
            // Chromium may open a speculative connection before the request.
            client.set_read_timeout(Some(Duration::from_millis(250))).unwrap();
            let mut buf = [0; 4096];
            if client.read(&mut buf).unwrap_or(0) > 0 {
                let _ = write!(client, "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{MENU}", MENU.len());
            }
        }
    });
    let done = completed.clone();
    gpui_platform::application().run(move |cx| {
        let session = get(86003, "live-canvas").unwrap();
        session.shown.store(true, Relaxed);
        let window = cx.open_window(WindowOptions {
            window_bounds: Some(WindowBounds::Windowed(gpui::Bounds::new(
                point(px(0.), px(0.)), size(px(480.), px(320.)),
            ))),
            show: false, focus: false, titlebar: None, ..Default::default()
        }, |window, cx| {
            attach_window(window, cx);
            cx.new(|cx| surface::Surface::new(session.clone(), false, cx))
        }).unwrap();
        #[cfg(windows)]
        assert!(webview2::is_enabled(), "{:?}", webview2::unavailable_reason());
        #[cfg(target_os = "linux")]
        assert!(cef_linux::is_enabled());
        cx.spawn(async move |cx| {
            // Detached task failures must also end the temporary event loop.
            struct Quit(AsyncApp);
            impl Drop for Quit {
                fn drop(&mut self) { self.0.update(|cx| cx.quit()); }
            }
            let _quit = Quit(cx.clone());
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
                }).unwrap();
            };
            let motion = |x, y| MouseMoveEvent {
                position: point(px(x), px(y)), ..Default::default()
            }.to_platform_input();
            let key = |cx: &mut AsyncApp, key: &str, text: Option<&str>, modifiers| {
                let keystroke = Keystroke { key: key.into(), key_char: text.map(str::to_owned), modifiers };
                send(cx, KeyDownEvent {
                    keystroke: keystroke.clone(), is_held: false, prefer_character_input: false,
                }.to_platform_input());
                send(cx, KeyUpEvent { keystroke }.to_platform_input());
            };
            send(cx, motion(50., 15.));
            expect_title(&session, cx, "hover").await;
            send(cx, MouseDownEvent { position, button, modifiers, click_count: 1, first_mouse: false }.to_platform_input());
            send(cx, MouseUpEvent { position, button, modifiers, click_count: 1 }.to_platform_input());
            expect_title(&session, cx, "open").await;
            for y in [45., 75., 105., 135., 105.] {
                send(cx, motion(50., y));
            }
            expect_title(&session, cx, "row 3 buttons 0").await;
            send(cx, motion(-5., 105.));
            expect_title(&session, cx, "outside").await;
            send(cx, motion(50., 105.));
            expect_title(&session, cx, "row 3 buttons 0").await;
            send(cx, ScrollWheelEvent {
                position, delta: ScrollDelta::Lines(point(0., -3.)), ..Default::default()
            }.to_platform_input());
            expect_title(&session, cx, "wheel 1 false").await;
            send(cx, ScrollWheelEvent {
                position, modifiers: Modifiers::control(),
                delta: ScrollDelta::Lines(point(0., 3.)), ..Default::default()
            }.to_platform_input());
            expect_title(&session, cx, "wheel -1 true").await;
            #[cfg(target_os = "linux")]
            {
                key(cx, "k", Some("k"), modifiers);
                expect_title(&session, cx, "key k KeyK").await;
                key(cx, "escape", None, modifiers);
                expect_title(&session, cx, "key Escape Escape").await;
                let position = point(px(25.), px(193.));
                send(cx, motion(25., 193.));
                send(cx, MouseDownEvent { position, button, modifiers, click_count: 1, first_mouse: false }.to_platform_input());
                send(cx, MouseUpEvent { position, button, modifiers, click_count: 1 }.to_platform_input());
                key(cx, "a", Some("a"), modifiers);
                key(cx, "k", Some("k"), modifiers);
                key(cx, "b", Some("B"), Modifiers::shift());
                expect_title(&session, cx, "text aB").await;
            }
            session.request("inspect", json!({"enabled":true})).await.expect("Design mode");
            assert!(session.inspecting());
            send(cx, motion(50., 65.));
            key(cx, "up", None, modifiers);
            key(cx, "enter", None, Modifiers::shift());
            let start = Instant::now();
            loop {
                if let Ok(event) = session.events.1.try_recv() {
                    if event["event"] != "selection" || event["data"]["kind"] != "pick" { continue; }
                    assert_eq!(event["data"]["element"]["tag"], "section", "{event}");
                    assert_eq!(event["data"]["modifiers"]["shift"], true, "{event}");
                    break;
                }
                assert!(start.elapsed() < Duration::from_secs(4), "missing keyboard annotation");
                cx.background_executor().timer(Duration::from_millis(20)).await;
            }
            release(&session);
            shutdown_sync(Duration::from_secs(3));
            done.store(true, Relaxed);
        }).detach();
    });
    let succeeded = completed.swap(true, Relaxed);
    let _ = std::net::TcpStream::connect(address);
    server.join().unwrap();
    assert!(succeeded);
}
