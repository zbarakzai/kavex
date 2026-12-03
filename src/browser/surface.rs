use super::{Frame, Rect, Session, Viewport};
use gpui::{prelude::*, *};
use serde_json::{Value, json};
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
    inspect_press: Option<Point<f32>>,
    in_page: bool,
    browsing: bool,
    was_inspecting: bool,
}

#[derive(Clone)]
struct Target {
    rect: Rect,
    label: String,
    viewport: Option<(u32, u32)>,
}

impl Target {
    fn read(data: &Value) -> Option<Self> {
        let el = &data["element"];
        let r = &el["rect"];
        let rect = Rect {
            x: r["x"].as_f64()? as f32,
            y: r["y"].as_f64()? as f32,
            width: r["width"].as_f64()? as f32,
            height: r["height"].as_f64()? as f32,
        };
        if ![rect.x, rect.y, rect.width, rect.height]
            .iter()
            .all(|v| v.is_finite())
            || rect.width <= 0.
            || rect.height <= 0.
        {
            return None;
        }
        let viewport = data["viewport"]["width"]
            .as_u64()
            .zip(data["viewport"]["height"].as_u64())
            .and_then(|(w, h)| Some((w.try_into().ok()?, h.try_into().ok()?)));
        let label = data["label"]
            .as_str()
            .or_else(|| el["tag"].as_str())
            .unwrap_or("");
        Some(Self {
            rect,
            label: label.chars().filter(|c| !c.is_control()).take(80).collect(),
            viewport,
        })
    }
}

#[derive(Default)]
pub(super) struct Highlight {
    hover: Option<Target>,
    anchor: Option<Target>,
    selected: bool,
}

impl Highlight {
    pub(super) fn apply(&mut self, data: &Value, inspecting: bool) {
        match data["kind"].as_str() {
            Some("hover") if inspecting && !self.selected => self.hover = Target::read(data),
            Some("pick") if inspecting => {
                if let Some(anchor) = Target::read(data) {
                    self.anchor = Some(anchor);
                    self.selected = true;
                    self.hover = None;
                }
            }
            Some("anchor") if self.selected => self.anchor = Target::read(data),
            Some("leave") => self.hover = None,
            Some("clear") => *self = Self::default(),
            _ => {}
        }
    }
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
            inspect_press: None,
            in_page: false,
            browsing: false,
            was_inspecting: false,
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
        let explicit = self.session.region.load(Relaxed);
        if !explicit && self.inspect_press.is_none() {
            self.drag = None;
        }
        let can_drag = self.session.inspecting()
            && !self.browsing
            && !self.session.highlight.lock().unwrap().selected;
        if !explicit && !can_drag {
            self.inspect_press = None;
            return false;
        }
        let Some((bounds, viewport)) = self.target.get() else {
            return explicit;
        };
        if kind == "down" && !bounds.contains(&position) {
            return explicit;
        }
        let position = point(
            ((position.x - bounds.origin.x) / bounds.size.width).clamp(0., 1.)
                * viewport.width as f32,
            ((position.y - bounds.origin.y) / bounds.size.height).clamp(0., 1.)
                * viewport.height as f32,
        );
        if !explicit {
            match kind {
                "down" if left => self.inspect_press = Some(position),
                "move" if left && self.drag.is_none() => {
                    if let Some(start) = self
                        .inspect_press
                        .filter(|start| drag_started(*start, position))
                    {
                        self.drag = Some((start, position));
                        self.leave_page();
                    }
                }
                "up" if left => self.inspect_press = None,
                _ => {}
            }
            if self.drag.is_none() {
                return false;
            }
        }
        match kind {
            "down" if explicit && left => self.drag = Some((position, position)),
            "move" => {
                if let Some((_, end)) = &mut self.drag {
                    *end = position;
                }
            }
            "up" if left => {
                if let Some((start, _)) = self.drag.take() {
                    let rect = region_rect(start, position);
                    let min = if explicit { 3. } else { 12. };
                    if rect.width >= min && rect.height >= min {
                        self.session.region.store(false, Relaxed);
                        self.session.event("region", json!({"implicit":!explicit,"rect":{"x":rect.x,"y":rect.y,"width":rect.width,"height":rect.height}}));
                    }
                }
            }
            _ => {}
        }
        cx.notify();
        true
    }

    fn pointer(
        &mut self,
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
        if bounds.contains(&position) {
            self.in_page = true;
        } else {
            self.leave_page();
            if kind != "up" || self.session.inspecting() && !self.browsing {
                return;
            }
        }
        let x = (position.x - bounds.origin.x) / bounds.size.width * viewport.width as f32;
        let y = (position.y - bounds.origin.y) / bounds.size.height * viewport.height as f32;
        let mut params = json!({
            "kind":kind,"x":x,"y":y,"modifiers":modifiers(state),"count":click_count,
            "viewport":{"width":viewport.width,"height":viewport.height},
        });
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

    fn leave_page(&mut self) {
        if std::mem::take(&mut self.in_page) {
            self.session.highlight.lock().unwrap().hover = None;
            self.session
                .input("pointer", json!({"kind":"leave","x":0,"y":0}));
        }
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
        let inspecting = self.session.inspecting();
        if inspecting && !self.was_inspecting && !selecting_region {
            self.pointer(
                "move",
                window.mouse_position(),
                None,
                Modifiers::default(),
                0,
                (0., 0.),
            );
        }
        self.was_inspecting = inspecting;
        if self.browsing && (!focused || !inspecting || !window.is_window_active()) {
            self.browsing = false;
            if inspecting {
                self.session
                    .input("key", json!({"kind":"up","key":"space"}));
            }
        }
        if selecting_region {
            self.inspect_press = None;
        } else if !inspecting || self.browsing || self.inspect_press.is_none() {
            self.drag = None;
            self.inspect_press = None;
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
                if !this.session.highlight.lock().unwrap().selected || this.browsing {
                    this.focus(window, cx);
                }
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
                    if this.drag.is_none() {
                        this.inspect_press = None;
                    }
                    this.leave_page();
                    cx.notify();
                }
            }))
            .on_scroll_wheel(cx.listener(|this, ev: &ScrollWheelEvent, _, cx| {
                if this.session.region.load(Relaxed) || this.drag.is_some() {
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
                    let implicit_drag = this.drag.is_some() && !this.session.region.load(Relaxed);
                    this.session.region.store(false, Relaxed);
                    this.drag = None;
                    this.inspect_press = None;
                    if !implicit_drag {
                        this.session.event("escape", json!({}));
                    }
                    cx.notify();
                    cx.stop_propagation();
                } else if (stroke.modifiers.platform || stroke.modifiers.control)
                    && !stroke.modifiers.alt
                    && stroke.modifiers.shift
                    && stroke.key.eq_ignore_ascii_case("d")
                {
                    this.session.event("shortcut", json!({"key":"design"}));
                    cx.stop_propagation();
                } else if (stroke.modifiers.platform || stroke.modifiers.control)
                    && !stroke.modifiers.alt
                    && !stroke.modifiers.shift
                    && matches!(stroke.key.as_str(), "l" | "r")
                {
                    this.session.event("shortcut", json!({"key":stroke.key}));
                    cx.stop_propagation();
                } else if this.session.inspecting() {
                    if !this.session.region.load(Relaxed)
                        && matches!(stroke.key.as_str(), "space" | " ")
                    {
                        this.browsing = true;
                        cx.notify();
                    }
                    if !this.session.region.load(Relaxed) {
                        this.session
                            .input("key", json!({"kind":"down","key":stroke.key}));
                    }
                    cx.stop_propagation();
                } else if this.key("down", stroke) {
                    cx.stop_propagation();
                }
            }))
            .on_key_up(cx.listener(|this, ev: &KeyUpEvent, _, cx| {
                let stroke = &ev.keystroke;
                if this.session.inspecting() && matches!(stroke.key.as_str(), "space" | " ") {
                    this.browsing = false;
                    this.session
                        .input("key", json!({"kind":"up","key":"space"}));
                    cx.notify();
                    cx.stop_propagation();
                    return;
                }
                if stroke.key == "escape"
                    || (stroke.modifiers.platform || stroke.modifiers.control)
                        && !stroke.modifiers.alt
                        && stroke.modifiers.shift
                        && stroke.key.eq_ignore_ascii_case("d")
                    || (stroke.modifiers.platform || stroke.modifiers.control)
                        && !stroke.modifiers.alt
                        && !stroke.modifiers.shift
                        && matches!(stroke.key.as_str(), "l" | "r")
                    || this.key("up", stroke)
                {
                    cx.stop_propagation();
                }
            }));
        if selecting_region || inspecting && !self.browsing {
            view.style().mouse_cursor = Some(CursorStyle::Crosshair);
        }
        view = view.on_mouse_up_out(
            MouseButton::Left,
            cx.listener(|this, ev: &MouseUpEvent, _, cx| {
                if this.drag.is_some() {
                    this.region_pointer("up", ev.position, true, cx);
                }
            }),
        );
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
                    let shown_viewport = size_hint.map_or(viewport, |s| Viewport {
                        width: s.width.0 as u32,
                        height: s.height.0 as u32,
                        scale,
                    });
                    target.set((!fit.is_empty()).then_some((fit, shown_viewport)));
                    if !bounds.is_empty() {
                        session.resize(viewport);
                    }
                    (fit, shown_viewport)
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
                    if let Some(rect) = region {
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
                    } else if inspecting && !selecting_region && frame.is_some() {
                        let (target, selected) = {
                            let highlight = paint_session.highlight.lock().unwrap();
                            (
                                highlight
                                    .anchor
                                    .as_ref()
                                    .or(highlight.hover.as_ref())
                                    .cloned(),
                                highlight.selected,
                            )
                        };
                        if let Some(target) = target.filter(|t| {
                            t.viewport
                                .is_none_or(|v| v == (viewport.width, viewport.height))
                        }) {
                            paint_highlight(&target, selected, fit, viewport, window, cx);
                        }
                    }
                    if focused && !inspecting && !selecting_region {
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

fn label_bounds(
    target: Bounds<Pixels>,
    page: Bounds<Pixels>,
    text_width: Pixels,
) -> Bounds<Pixels> {
    let height = px(19.);
    let width = (text_width + px(12.)).min(page.size.width);
    let x = target.left().min(page.right() - width).max(page.left());
    let above = target.top() - height - px(3.);
    let y = if above >= page.top() {
        above
    } else {
        target.bottom() + px(3.)
    };
    Bounds::new(
        point(x, y.min(page.bottom() - height).max(page.top())),
        size(width, height),
    )
}

fn paint_highlight(
    target: &Target,
    selected: bool,
    page: Bounds<Pixels>,
    viewport: Viewport,
    window: &mut Window,
    cx: &mut App,
) {
    let outline = project(target.rect, page, viewport);
    let visible = outline.intersect(&page);
    if visible.is_empty() {
        return;
    }
    let (edge, wash, badge, thickness) = if selected {
        (0xa68cff, 0x9a76ff29, 0x6452b9, 2.)
    } else {
        (0xb9a6ff, 0x9a76ff14, 0x30264c, 1.)
    };
    // Clip, don't redraw a border at the edge of the viewport if the real
    // element continues past it. The badge itself stays fully on the page.
    window.with_content_mask(Some(ContentMask { bounds: page }), |window| {
        window.paint_quad(quad(
            outline,
            px(2.),
            rgba(wash),
            px(thickness),
            rgb(edge),
            BorderStyle::Solid,
        ));
        if target.label.is_empty() || page.size.height < px(19.) || page.size.width < px(30.) {
            return;
        }
        let text = &target.label;
        let run = TextRun {
            len: text.len(),
            font: font("Geist Mono"),
            color: rgb(0xf8f5ff).into(),
            background_color: None,
            underline: None,
            strikethrough: None,
        };
        let line = window
            .text_system()
            .shape_line(text.clone().into(), px(11.), &[run], None);
        let badge_bounds = label_bounds(visible, page, line.width);
        window.paint_quad(quad(
            badge_bounds,
            px(3.),
            rgb(badge),
            px(0.),
            rgb(badge),
            BorderStyle::Solid,
        ));
        let inset = Bounds::new(
            badge_bounds.origin + point(px(6.), px(0.)),
            size(badge_bounds.size.width - px(12.), badge_bounds.size.height),
        );
        window.with_content_mask(Some(ContentMask { bounds: inset }), |window| {
            let _ = line.paint(
                inset.origin,
                badge_bounds.size.height,
                TextAlign::Left,
                None,
                window,
                cx,
            );
        });
    });
}

fn region_rect(start: Point<f32>, end: Point<f32>) -> Rect {
    Rect {
        x: start.x.min(end.x),
        y: start.y.min(end.y),
        width: (end.x - start.x).abs(),
        height: (end.y - start.y).abs(),
    }
}

fn drag_started(start: Point<f32>, end: Point<f32>) -> bool {
    (end.x - start.x).hypot(end.y - start.y) > 5.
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
    use super::{
        Highlight, Rect, Viewport, contained, drag_started, label_bounds, project, region_rect,
    };
    use gpui::{Bounds, point, px, size};
    use serde_json::json;

    #[test]
    fn region_is_the_same_when_dragged_from_bottom_right() {
        let rect = region_rect(point(90., 70.), point(30., 20.));
        assert_eq!(
            (rect.x, rect.y, rect.width, rect.height),
            (30., 20., 60., 50.)
        );
    }

    #[test]
    fn small_pointer_jitter_does_not_turn_a_pick_into_a_drag() {
        assert!(!drag_started(point(20., 20.), point(23., 24.)));
        assert!(drag_started(point(20., 20.), point(24., 24.)));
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

    #[test]
    fn inspector_label_flips_below_and_clamps_to_page_edge() {
        let page = Bounds::new(point(px(10.), px(20.)), size(px(100.), px(100.)));
        let target = Bounds::new(point(px(100.), px(22.)), size(px(8.), px(16.)));
        assert_eq!(
            label_bounds(target, page, px(28.)).origin,
            point(px(70.), px(41.))
        );
        let target = Bounds::new(point(px(28.), px(80.)), size(px(40.), px(30.)));
        assert_eq!(
            label_bounds(target, page, px(28.)).origin,
            point(px(28.), px(58.))
        );
    }

    #[test]
    fn inspector_keeps_the_selected_anchor_when_hover_leaves_or_moves() {
        let mut highlight = Highlight::default();
        let pick = |kind, x| json!({"kind":kind,"label":"button#example","element":{"rect":{"x":x,"y":4,"width":120,"height":20}}});
        highlight.apply(&pick("hover", 8), true);
        assert_eq!(highlight.hover.as_ref().unwrap().label, "button#example");
        highlight.apply(&pick("pick", 8), true);
        highlight.apply(&json!({"kind":"leave"}), true);
        highlight.apply(&pick("hover", 22), true);
        assert!(highlight.hover.is_none());
        assert_eq!(highlight.anchor.as_ref().unwrap().rect.x, 8.);
        highlight.apply(&pick("anchor", 14), true);
        assert_eq!(highlight.anchor.as_ref().unwrap().rect.x, 14.);
        highlight.apply(&json!({"kind":"clear"}), true);
        highlight.apply(&pick("anchor", 8), false);
        assert!(!highlight.selected && highlight.anchor.is_none());
    }
}
