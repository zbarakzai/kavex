use super::{Frame, Rect, Session, Viewport};
use gpui::{prelude::*, *};
use serde_json::json;
use std::{
    cell::Cell,
    ops::Range,
    rc::Rc,
    sync::{Arc, atomic::Ordering::Relaxed},
};

pub(super) struct Surface {
    session: Arc<Session>,
    frame: Option<Frame>,
    focus: FocusHandle,
    marked: String,
    target: Rc<Cell<Option<(Bounds<Pixels>, Viewport)>>>,
    drag: Option<(Point<f32>, Point<f32>)>,
}

impl Surface {
    pub(super) fn new(session: Arc<Session>, cx: &mut Context<Self>) -> Self {
        let receiver = session.frames.1.clone();
        cx.spawn(async move |this, cx| {
            while let Ok(event) = receiver.recv().await {
                if this
                    .update(cx, |surface, cx| {
                        match event {
                            super::FrameUpdate::Image(frame) => {
                                if let Some(old) = surface.frame.replace(frame) {
                                    cx.drop_image(old.0, None);
                                }
                            }
                            super::FrameUpdate::Clear => {
                                if let Some(old) = surface.frame.take() {
                                    cx.drop_image(old.0, None);
                                }
                            }
                            super::FrameUpdate::Redraw => {}
                        }
                        cx.notify();
                    })
                    .is_err()
                {
                    break;
                }
            }
        })
        .detach();
        Self {
            session,
            frame: None,
            focus: cx.focus_handle(),
            marked: String::new(),
            target: Default::default(),
            drag: None,
        }
    }

    pub(super) fn release_frame(&mut self, window: &mut Window) {
        if let Some(frame) = self.frame.take() {
            let _ = window.drop_image(frame.0);
        }
    }

    pub(super) fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn region_pointer(
        &mut self,
        kind: &str,
        position: Point<Pixels>,
        left: bool,
        cx: &mut Context<Self>,
    ) -> bool {
        if !self.session.region.load(Relaxed) {
            return false;
        }
        let Some((bounds, viewport)) = self.target.get() else {
            return true;
        };
        if kind == "down" && !bounds.contains(&position) {
            return true;
        }
        let position = point(
            ((position.x - bounds.origin.x) / bounds.size.width).clamp(0., 1.)
                * viewport.width as f32,
            ((position.y - bounds.origin.y) / bounds.size.height).clamp(0., 1.)
                * viewport.height as f32,
        );
        match kind {
            "down" if left => self.drag = Some((position, position)),
            "move" => {
                if let Some((_, end)) = &mut self.drag {
                    *end = position;
                }
            }
            "up" if left => {
                if let Some((start, _)) = self.drag.take() {
                    let rect = region_rect(start, position);
                    if rect.width >= 3. && rect.height >= 3. {
                        self.session.region.store(false, Relaxed);
                        self.session.event("region", json!({"rect":{"x":rect.x,"y":rect.y,"width":rect.width,"height":rect.height}}));
                    }
                }
            }
            _ => {}
        }
        cx.notify();
        true
    }

    fn pointer(
        &self,
        kind: &str,
        position: Point<Pixels>,
        button: Option<MouseButton>,
        state: Modifiers,
        click_count: usize,
        wheel: (f32, f32),
    ) {
        let Some((bounds, viewport)) = self.target.get() else {
            return;
        };
        if !bounds.contains(&position) && kind != "up" {
            return;
        }
        let x = (position.x - bounds.origin.x) / bounds.size.width * viewport.width as f32;
        let y = (position.y - bounds.origin.y) / bounds.size.height * viewport.height as f32;
        let mut params =
            json!({"kind":kind,"x":x,"y":y,"modifiers":modifiers(state),"count":click_count});
        if let Some(button) = button {
            params["button"] = json!(match button {
                MouseButton::Left => "left",
                MouseButton::Middle => "middle",
                MouseButton::Right => "right",
                _ => return,
            });
        }
        if kind == "wheel" {
            params["deltaX"] = json!(wheel.0);
            params["deltaY"] = json!(wheel.1);
        }
        self.session.input("pointer", params);
    }

    fn key(&self, kind: &str, stroke: &Keystroke) -> bool {
        if matches!(
            stroke.key.as_str(),
            "shift" | "control" | "alt" | "cmd" | "super" | "fn"
        ) {
            return false;
        }
        // Printable text and IME commits go through the native text handler.
        // Keys without text (and modified shortcuts) go to the browser directly.
        if stroke.key_char.is_some() && !stroke.modifiers.control && !stroke.modifiers.platform {
            return false;
        }
        self.session.input(
            "key",
            json!({"kind":kind,"key":stroke.key,"modifiers":modifiers(stroke.modifiers)}),
        );
        true
    }
}

fn modifiers(state: Modifiers) -> Vec<&'static str> {
    [
        (state.control, "control"),
        (state.alt, "alt"),
        (state.platform, "meta"),
        (state.shift, "shift"),
    ]
    .into_iter()
    .filter_map(|(held, name)| held.then_some(name))
    .collect()
}

impl Render for Surface {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let session = self.session.clone();
        let paint_session = session.clone();
        let frame = self.frame.clone();
        let size_hint = frame.as_ref().map(|frame| frame.0.size(0));
        let target = self.target.clone();
        let focus = self.focus.clone();
        let focused = focus.is_focused(window);
        let entity = cx.entity();
        let selecting_region = self.session.region.load(Relaxed);
        if !selecting_region {
            self.drag = None;
        }
        let region = self.drag.map(|(start, end)| region_rect(start, end));

        let mut view = div()
            .id(SharedString::from(self.session.key.clone()))
            .size_full()
            .overflow_hidden()
            .bg(rgb(0x14161a))
            .track_focus(&self.focus)
            .key_context("Browser")
            .on_any_mouse_down(cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                this.focus(window, cx);
                this.session.touched();
                if this.region_pointer("down", ev.position, ev.button == MouseButton::Left, cx) {
                    return;
                }
                this.pointer(
                    "down",
                    ev.position,
                    Some(ev.button),
                    ev.modifiers,
                    ev.click_count,
                    (0., 0.),
                );
            }))
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, _, cx| {
                if this.region_pointer(
                    "move",
                    ev.position,
                    ev.pressed_button == Some(MouseButton::Left),
                    cx,
                ) {
                    return;
                }
                this.pointer(
                    "move",
                    ev.position,
                    ev.pressed_button,
                    ev.modifiers,
                    0,
                    (0., 0.),
                );
            }))
            .on_hover(cx.listener(|this, hovered: &bool, _, cx| {
                if !hovered {
                    this.drag = None;
                    *this.session.highlight.lock().unwrap() = None;
                    this.session
                        .input("pointer", json!({"kind":"leave","x":0,"y":0}));
                    cx.notify();
                }
            }))
            .on_scroll_wheel(cx.listener(|this, ev: &ScrollWheelEvent, _, cx| {
                if this.session.region.load(Relaxed) {
                    cx.stop_propagation();
                    return;
                }
                let delta = match ev.delta {
                    ScrollDelta::Pixels(p) => (-f32::from(p.x), -f32::from(p.y)),
                    ScrollDelta::Lines(p) => (-p.x * 40., -p.y * 40.),
                };
                this.pointer("wheel", ev.position, None, ev.modifiers, 0, delta);
                cx.stop_propagation();
            }))
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                let stroke = &ev.keystroke;
                if stroke.key == "escape" {
                    this.session.region.store(false, Relaxed);
                    this.drag = None;
                    this.session.event("escape", json!({}));
                    cx.notify();
                    cx.stop_propagation();
                } else if (stroke.modifiers.platform || stroke.modifiers.control)
                    && !stroke.modifiers.alt
                    && !stroke.modifiers.shift
                    && matches!(stroke.key.as_str(), "l" | "r")
                {
                    this.session.event("shortcut", json!({"key":stroke.key}));
                    cx.stop_propagation();
                } else if this.key("down", stroke) {
                    cx.stop_propagation();
                }
            }))
            .on_key_up(cx.listener(|this, ev: &KeyUpEvent, _, cx| {
                let stroke = &ev.keystroke;
                if stroke.key == "escape"
                    || (stroke.modifiers.platform || stroke.modifiers.control)
                        && !stroke.modifiers.alt
                        && !stroke.modifiers.shift
                        && matches!(stroke.key.as_str(), "l" | "r")
                    || this.key("up", stroke)
                {
                    cx.stop_propagation();
                }
            }));
        if selecting_region {
            view.style().mouse_cursor = Some(CursorStyle::Crosshair);
        }
        for button in [MouseButton::Left, MouseButton::Middle, MouseButton::Right] {
            view = view.on_mouse_up(
                button,
                cx.listener(|this, ev: &MouseUpEvent, _, cx| {
                    if this.region_pointer("up", ev.position, ev.button == MouseButton::Left, cx) {
                        return;
                    }
                    this.pointer(
                        "up",
                        ev.position,
                        Some(ev.button),
                        ev.modifiers,
                        ev.click_count,
                        (0., 0.),
                    );
                }),
            );
        }
        view.child(
            canvas(
                move |bounds, window, _| {
                    let scale = window.scale_factor().clamp(0.5, 4.);
                    // Match the helper's bounded CSS viewport, independent of raster scale.
                    let width = f32::from(bounds.size.width).round().clamp(1., 1600.) as u32;
                    let height = f32::from(bounds.size.height).round().clamp(1., 1000.) as u32;
                    let viewport = Viewport {
                        width,
                        height,
                        scale,
                    };
                    let fit = size_hint
                        .map(|s| contained(bounds, s.width.0 as f32, s.height.0 as f32))
                        .unwrap_or(bounds);
                    target.set((!fit.is_empty()).then_some((fit, viewport)));
                    if !bounds.is_empty() {
                        session.resize(viewport);
                    }
                    (fit, viewport)
                },
                move |bounds, (fit, viewport), window, cx| {
                    if let Some(frame) = &frame {
                        let _ = window.paint_image(
                            bounds,
                            fit,
                            Corners::default(),
                            frame.0.clone(),
                            0,
                            false,
                        );
                    }
                    if let Some(rect) = region.or_else(|| *paint_session.highlight.lock().unwrap())
                    {
                        let highlight = project(rect, fit, viewport).intersect(&fit);
                        if !highlight.is_empty() {
                            window.paint_quad(quad(
                                highlight,
                                px(0.),
                                rgba(0x2587ff25),
                                px(2.),
                                rgb(0x2587ff),
                                BorderStyle::Solid,
                            ));
                        }
                    }
                    if focused {
                        window.handle_input(
                            &focus,
                            ElementInputHandler::new(fit, entity.clone()),
                            cx,
                        );
                    }
                },
            )
            .size_full(),
        )
    }
}

fn contained(bounds: Bounds<Pixels>, width: f32, height: f32) -> Bounds<Pixels> {
    if width <= 0. || height <= 0. {
        return bounds;
    }
    let scale = (f32::from(bounds.size.width) / width).min(f32::from(bounds.size.height) / height);
    let size = size(px(width * scale), px(height * scale));
    Bounds::new(
        bounds.origin
            + point(
                (bounds.size.width - size.width) / 2.,
                (bounds.size.height - size.height) / 2.,
            ),
        size,
    )
}

fn project(rect: Rect, bounds: Bounds<Pixels>, viewport: Viewport) -> Bounds<Pixels> {
    let scale_x = bounds.size.width / viewport.width as f32;
    let scale_y = bounds.size.height / viewport.height as f32;
    Bounds::new(
        bounds.origin + point(scale_x * rect.x, scale_y * rect.y),
        size(scale_x * rect.width, scale_y * rect.height),
    )
}

fn region_rect(start: Point<f32>, end: Point<f32>) -> Rect {
    Rect {
        x: start.x.min(end.x),
        y: start.y.min(end.y),
        width: (end.x - start.x).abs(),
        height: (end.y - start.y).abs(),
    }
}

impl EntityInputHandler for Surface {
    fn text_for_range(
        &mut self,
        range: Range<usize>,
        adjusted: &mut Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<String> {
        let units: Vec<u16> = self.marked.encode_utf16().collect();
        let range = range.start.min(units.len())..range.end.min(units.len());
        *adjusted = Some(range.clone());
        Some(String::from_utf16_lossy(&units[range]))
    }

    fn selected_text_range(
        &mut self,
        _: bool,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<UTF16Selection> {
        let end = self.marked.encode_utf16().count();
        Some(UTF16Selection {
            range: end..end,
            reversed: false,
        })
    }

    fn marked_text_range(&self, _: &mut Window, _: &mut Context<Self>) -> Option<Range<usize>> {
        (!self.marked.is_empty()).then(|| 0..self.marked.encode_utf16().count())
    }

    fn unmark_text(&mut self, _: &mut Window, _: &mut Context<Self>) {
        self.marked.clear();
    }

    fn replace_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: &mut Window,
        _: &mut Context<Self>,
    ) {
        self.marked.clear();
        if !text.is_empty() {
            self.session.input("text", json!({"text":text}));
        }
    }

    fn replace_and_mark_text_in_range(
        &mut self,
        _: Option<Range<usize>>,
        text: &str,
        _: Option<Range<usize>>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) {
        self.marked = text.to_owned();
    }

    fn bounds_for_range(
        &mut self,
        _: Range<usize>,
        element: Bounds<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<Bounds<Pixels>> {
        Some(Bounds::new(element.origin, size(px(1.), px(18.))))
    }

    fn character_index_for_point(
        &mut self,
        _: Point<Pixels>,
        _: &mut Window,
        _: &mut Context<Self>,
    ) -> Option<usize> {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::{Rect, Viewport, contained, project, region_rect};
    use gpui::{Bounds, point, px, size};

    #[test]
    fn region_is_the_same_when_dragged_from_bottom_right() {
        let rect = region_rect(point(90., 70.), point(30., 20.));
        assert_eq!(
            (rect.x, rect.y, rect.width, rect.height),
            (30., 20., 60., 50.)
        );
    }

    #[test]
    fn inspector_rect_accounts_for_letterboxing_and_display_scale() {
        let bounds = Bounds::new(point(px(10.), px(20.)), size(px(100.), px(100.)));
        let fit = contained(bounds, 200., 100.);
        let rect = project(
            Rect {
                x: 20.,
                y: 10.,
                width: 40.,
                height: 20.,
            },
            fit,
            Viewport {
                width: 200,
                height: 100,
                scale: 2.,
            },
        );
        assert_eq!(
            rect,
            Bounds::new(point(px(20.), px(50.)), size(px(20.), px(10.)))
        );
    }
}
