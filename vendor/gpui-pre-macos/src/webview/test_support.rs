//! Native input and focus helpers for the macOS integration tests.

use super::*;

impl NativeWebView {
    /// Requests raw AppKit `makeFirstResponder:` for this webview without
    /// authorizing focus first (simulating WebKit autofocus / JS `el.focus()`
    /// / forwarded `mouseDown:` during Design Mode).
    pub fn request_raw_first_responder(&self) -> bool {
        unsafe {
            let win: id = msg_send![self.host_view, window];
            if win.is_null() {
                return false;
            }
            let _: BOOL = msg_send![win, makeFirstResponder: self.webview];
            webview_owns_focus(self.webview)
        }
    }

    pub fn allows_magnification(&self) -> bool {
        unsafe {
            let can: BOOL = msg_send![self.webview, respondsToSelector: sel!(allowsMagnification)];
            if can != YES {
                return false;
            }
            let val: BOOL = msg_send![self.webview, allowsMagnification];
            val == YES
        }
    }

    pub fn page_zoom(&self) -> f64 {
        unsafe {
            let can: BOOL = msg_send![self.webview, respondsToSelector: sel!(pageZoom)];
            if can != YES {
                return 1.0;
            }
            msg_send![self.webview, pageZoom]
        }
    }

    pub fn magnification(&self) -> f64 {
        unsafe {
            let can: BOOL = msg_send![self.webview, respondsToSelector: sel!(magnification)];
            if can != YES {
                return 1.0;
            }
            msg_send![self.webview, magnification]
        }
    }

    /// Exercise the host's event callbacks in the integration-test window.
    /// Does not post events to the system or move the user's cursor.
    #[doc(hidden)]
    pub fn send_test_mouse(&self, kind: &str, x: f64, y: f64) {
        use cocoa::appkit::NSEventType;
        unsafe {
            let win: id = msg_send![self.webview, window];
            let number: NSInteger = msg_send![win, windowNumber];
            let frame = NSView::frame(self.clip_view);
            let location = NSPoint::new(x, frame.size.height - y);
            let location: NSPoint = msg_send![self.clip_view, convertPoint: location toView: nil];
            let ty = match kind {
                "down" => NSEventType::NSLeftMouseDown,
                "up" => NSEventType::NSLeftMouseUp,
                "drag" => NSEventType::NSLeftMouseDragged,
                "move" | "cmd-move" => NSEventType::NSMouseMoved,
                _ => panic!("unknown test mouse event"),
            };
            let info: id = msg_send![class!(NSProcessInfo), processInfo];
            let timestamp: f64 = msg_send![info, systemUptime];
            let click_count = if matches!(ty, NSEventType::NSMouseMoved) { 0isize } else { 1isize };
            let flags = if kind == "cmd-move" {
                NSEventModifierFlags::NSCommandKeyMask
            } else {
                NSEventModifierFlags::empty()
            };
            let event: id = msg_send![class!(NSEvent),
                mouseEventWithType: ty location: location modifierFlags: flags
                timestamp: timestamp windowNumber: number context: nil
                eventNumber: 1isize clickCount: click_count pressure: 0.0f32];
            assert!(!event.is_null());
            match kind {
                "down" => { let _: () = msg_send![self.host_view, mouseDown: event]; }
                "up" => { let _: () = msg_send![self.host_view, mouseUp: event]; }
                "drag" => { let _: () = msg_send![self.host_view, mouseDragged: event]; }
                _ => { let _: () = msg_send![self.host_view, mouseMoved: event]; }
            }
        }
    }

    /// Deliver a precise two-axis scroll directly to this view without posting
    /// any input to the window server.
    #[doc(hidden)]
    pub fn send_test_scroll(&self, dx: i32, dy: i32) {
        use objc2_core_graphics::{CGEvent, CGScrollEventUnit};
        let cg = CGEvent::new_scroll_wheel_event2(None, CGScrollEventUnit::Pixel, 2, dy, dx, 0)
            .expect("create test scroll event");
        unsafe {
            let event = || -> id {
                let raw = (&*cg as *const CGEvent).cast::<c_void>();
                msg_send![class!(NSEvent), eventWithCGEvent: raw]
            };
            // Quartz and AppKit measure Y from opposite edges.
            let origin: NSPoint = msg_send![event(), locationInWindow];
            let frame = NSView::frame(self.clip_view);
            let inside = NSPoint::new(65., frame.size.height - 65.);
            let target: NSPoint = msg_send![self.clip_view, convertPoint: inside toView: nil];
            let mut location = CGEvent::location(Some(&cg));
            location.x += target.x - origin.x;
            location.y -= target.y - origin.y;
            CGEvent::set_location(Some(&cg), location);
            let _: () = msg_send![self.host_view, scrollWheel: event()];
        }
    }

    /// Dispatches a synthetic macOS key event through `performKeyEquivalent:`
    /// (for native integration tests).
    pub fn send_test_key_equivalent(&self, key: &str, cmd: bool, shift: bool, alt: bool, ctrl: bool) -> bool {
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let win: id = msg_send![self.webview, window];
            if win.is_null() {
                pool.drain();
                return false;
            }
            let win_num: NSInteger = msg_send![win, windowNumber];
            let mut flags = NSEventModifierFlags::empty();
            if cmd {
                flags |= NSEventModifierFlags::NSCommandKeyMask;
            }
            if shift {
                flags |= NSEventModifierFlags::NSShiftKeyMask;
            }
            if alt {
                flags |= NSEventModifierFlags::NSAlternateKeyMask;
            }
            if ctrl {
                flags |= NSEventModifierFlags::NSControlKeyMask;
            }
            let key_code: u16 = match key.to_ascii_lowercase().as_str() {
                "a" => 0,
                "d" => 2,
                "g" => 5,
                "z" => 6,
                "c" => 8,
                "v" => 9,
                "b" => 11,
                "r" => 15,
                "t" => 17,
                "1" => 18,
                "2" => 19,
                "=" | "+" => 24,
                "-" => 27,
                "0" => 29,
                "]" => 30,
                "[" => 33,
                "k" => 40,
                "/" | "?" => 44,
                "\u{001b}" => 53,
                _ => 0,
            };
            let chars = nsstring(key);
            let ev: id = msg_send![
                class!(NSEvent),
                keyEventWithType: cocoa::appkit::NSEventType::NSKeyDown
                location: NSPoint::new(50.0, 50.0)
                modifierFlags: flags
                timestamp: 1.0f64
                windowNumber: win_num
                context: nil
                characters: chars
                charactersIgnoringModifiers: chars
                isARepeat: NO
                keyCode: key_code
            ];
            let _: () = msg_send![chars, release];
            let res: BOOL = if !ev.is_null() {
                msg_send![self.webview, performKeyEquivalent: ev]
            } else {
                NO
            };
            pool.drain();
            res == YES
        }
    }

    /// Dispatches a raw macOS `keyDown:` event directly to `KavexWKWebView`
    /// (simulating WebKit2's unhandled-key re-dispatch after WebContent declines
    /// `preventDefault()`, for native integration tests).
    pub fn send_test_key_down(&self, key: &str, cmd: bool, shift: bool, alt: bool, ctrl: bool) {
        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let win: id = msg_send![self.webview, window];
            if win.is_null() {
                pool.drain();
                return;
            }
            let win_num: NSInteger = msg_send![win, windowNumber];
            let mut flags = NSEventModifierFlags::empty();
            if cmd {
                flags |= NSEventModifierFlags::NSCommandKeyMask;
            }
            if shift {
                flags |= NSEventModifierFlags::NSShiftKeyMask;
            }
            if alt {
                flags |= NSEventModifierFlags::NSAlternateKeyMask;
            }
            if ctrl {
                flags |= NSEventModifierFlags::NSControlKeyMask;
            }
            let key_code: u16 = match key.to_ascii_lowercase().as_str() {
                "a" => 0,
                "d" => 2,
                "g" => 5,
                "z" => 6,
                "c" => 8,
                "v" => 9,
                "b" => 11,
                "r" => 15,
                "t" => 17,
                "1" => 18,
                "2" => 19,
                "=" | "+" => 24,
                "-" => 27,
                "0" => 29,
                "]" => 30,
                "[" => 33,
                "k" => 40,
                "/" | "?" => 44,
                "\u{001b}" => 53,
                _ => 0,
            };
            let chars = nsstring(key);
            let ev: id = msg_send![
                class!(NSEvent),
                keyEventWithType: cocoa::appkit::NSEventType::NSKeyDown
                location: NSPoint::new(50.0, 50.0)
                modifierFlags: flags
                timestamp: 1.0f64
                windowNumber: win_num
                context: nil
                characters: chars
                charactersIgnoringModifiers: chars
                isARepeat: NO
                keyCode: key_code
            ];
            let _: () = msg_send![chars, release];
            if !ev.is_null() {
                let _: () = msg_send![self.webview, keyDown: ev];
            }
            pool.drain();
        }
    }

    /// Synthesizes a macOS AppKit trackpad pinch sequence (`NSEventTypeMagnify`:
    /// Began -> Changed(delta) -> Ended) at the center of this webview's clip
    /// frame and dispatches it to either `GPUIView` (`to_host = true`, exercising
    /// the full `GPUIView` -> GPUI `PinchEvent` -> `KavexWKWebView` path) or
    /// directly to `KavexWKWebView` (`to_host = false`).
    pub fn send_test_magnify(&self, to_host: bool, delta: f64) -> bool {
        use cocoa::appkit::{NSEventPhase, NSEventType};
        static FAKE_MAG_CLASS: OnceLock<usize> = OnceLock::new();
        let cls_ptr = *FAKE_MAG_CLASS.get_or_init(|| unsafe {
            let mut decl = ClassDecl::new("KavexTestMagnifyEvent", class!(NSEvent))
                .expect("register KavexTestMagnifyEvent");
            decl.add_ivar::<u64>("kPhase");
            decl.add_ivar::<f64>("kMag");
            decl.add_ivar::<f64>("kLocX");
            decl.add_ivar::<f64>("kLocY");
            decl.add_ivar::<NSInteger>("kWinNum");
            decl.add_ivar::<usize>("kWin");

            extern "C" fn ev_type(_: &Object, _: Sel) -> NSUInteger {
                NSEventType::NSEventTypeMagnify as NSUInteger
            }
            extern "C" fn ev_phase(this: &Object, _: Sel) -> NSUInteger {
                let raw: u64 = unsafe { *this.get_ivar("kPhase") };
                match raw {
                    1 => NSEventPhase::NSEventPhaseBegan.bits(),
                    4 => NSEventPhase::NSEventPhaseChanged.bits(),
                    8 => NSEventPhase::NSEventPhaseEnded.bits(),
                    _ => NSEventPhase::NSEventPhaseNone.bits(),
                }
            }
            extern "C" fn ev_momentum(_: &Object, _: Sel) -> NSUInteger {
                NSEventPhase::NSEventPhaseNone.bits()
            }
            extern "C" fn ev_mag(this: &Object, _: Sel) -> f64 {
                unsafe { *this.get_ivar("kMag") }
            }
            extern "C" fn ev_loc(this: &Object, _: Sel) -> NSPoint {
                unsafe { NSPoint::new(*this.get_ivar("kLocX"), *this.get_ivar("kLocY")) }
            }
            extern "C" fn ev_win_num(this: &Object, _: Sel) -> NSInteger {
                unsafe { *this.get_ivar("kWinNum") }
            }
            extern "C" fn ev_win(this: &Object, _: Sel) -> id {
                unsafe { (*this.get_ivar::<usize>("kWin")) as id }
            }
            extern "C" fn ev_ts(_: &Object, _: Sel) -> f64 {
                1.0
            }
            extern "C" fn ev_mods(_: &Object, _: Sel) -> NSUInteger {
                0
            }
            extern "C" fn ev_cg(_: &Object, _: Sel) -> *mut c_void {
                ptr::null_mut()
            }
            extern "C" fn ev_rot(_: &Object, _: Sel) -> f32 {
                0.0
            }
            decl.add_method(sel!(type), ev_type as extern "C" fn(&Object, Sel) -> NSUInteger);
            decl.add_method(sel!(phase), ev_phase as extern "C" fn(&Object, Sel) -> NSUInteger);
            decl.add_method(
                sel!(momentumPhase),
                ev_momentum as extern "C" fn(&Object, Sel) -> NSUInteger,
            );
            decl.add_method(sel!(magnification), ev_mag as extern "C" fn(&Object, Sel) -> f64);
            decl.add_method(sel!(locationInWindow), ev_loc as extern "C" fn(&Object, Sel) -> NSPoint);
            decl.add_method(sel!(windowNumber), ev_win_num as extern "C" fn(&Object, Sel) -> NSInteger);
            decl.add_method(sel!(window), ev_win as extern "C" fn(&Object, Sel) -> id);
            decl.add_method(sel!(timestamp), ev_ts as extern "C" fn(&Object, Sel) -> f64);
            decl.add_method(
                sel!(modifierFlags),
                ev_mods as extern "C" fn(&Object, Sel) -> NSUInteger,
            );
            decl.add_method(sel!(CGEvent), ev_cg as extern "C" fn(&Object, Sel) -> *mut c_void);
            decl.add_method(sel!(rotation), ev_rot as extern "C" fn(&Object, Sel) -> f32);
            decl.register() as *const Class as usize
        });

        unsafe {
            let pool = NSAutoreleasePool::new(nil);
            let win: id = msg_send![self.webview, window];
            let content_view: id = msg_send![self.host_view, superview];
            if win.is_null() || content_view.is_null() {
                pool.drain();
                return false;
            }
            let win_num: NSInteger = msg_send![win, windowNumber];
            let clip_frame: NSRect = NSView::frame(self.clip_view);
            let center_in_content = NSPoint::new(
                clip_frame.origin.x + clip_frame.size.width * 0.5,
                clip_frame.origin.y + clip_frame.size.height * 0.5,
            );
            let center_in_win: NSPoint =
                msg_send![content_view, convertPoint: center_in_content toView: nil];
            let target = if to_host { self.host_view } else { self.webview };
            let cls = cls_ptr as *const Class;

            for (phase_raw, mag) in [(1u64, 0.0f64), (4u64, delta), (8u64, 0.0f64)] {
                let ev: id = msg_send![cls, alloc];
                let ev: id = msg_send![ev, init];
                (*ev).set_ivar("kPhase", phase_raw);
                (*ev).set_ivar("kMag", mag);
                (*ev).set_ivar("kLocX", center_in_win.x);
                (*ev).set_ivar("kLocY", center_in_win.y);
                (*ev).set_ivar("kWinNum", win_num);
                (*ev).set_ivar("kWin", win as usize);
                let _: () = msg_send![target, magnifyWithEvent: ev];
                let _: () = msg_send![ev, release];
            }
            pool.drain();
            true
        }
    }
}
