use super::{Frame, MAX_CSS_HEIGHT, MAX_CSS_WIDTH, Rect, Session, Viewport};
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
    pin_press: PinPress,
    over_pin: bool,
    in_page: bool,
    browsing: bool,
    was_inspecting: bool,
}

#[derive(Clone)]
struct Target {
    rect: Rect,
    label: String,
    selector: Option<String>,
    selection_id: Option<String>,
    viewport: Option<(u32, u32)>,
}

fn read_rect(r: &Value) -> Option<Rect> {
    let rect = Rect {
        x: r["x"].as_f64()? as f32,
        y: r["y"].as_f64()? as f32,
        width: r["width"].as_f64()? as f32,
        height: r["height"].as_f64()? as f32,
    };
    ([
        rect.x,
        rect.y,
        rect.width,
        rect.height,
        rect.x + rect.width,
        rect.y + rect.height,
    ]
    .iter()
    .all(|v| v.is_finite())
        && rect.width > 0.
        && rect.height > 0.)
        .then_some(rect)
}

fn read_viewport(data: &Value) -> Option<(u32, u32)> {
    let view = &data["viewport"];
    Some((
        view["width"].as_u64()?.try_into().ok()?,
        view["height"].as_u64()?.try_into().ok()?,
    ))
}

fn matches_viewport(expected: Option<(u32, u32)>, viewport: Viewport) -> bool {
    expected.is_none_or(|size| size == (viewport.width, viewport.height))
}

impl Target {
    fn read(data: &Value) -> Option<Self> {
        let el = &data["element"];
        let label = data["label"]
            .as_str()
            .or_else(|| el["tag"].as_str())
            .unwrap_or("");
        Some(Self {
            rect: read_rect(&el["rect"])?,
            label: label.chars().filter(|c| !c.is_control()).take(36).collect(),
            selector: el["selector"].as_str().map(str::to_owned),
            selection_id: data["id"].as_str().map(str::to_owned),
            viewport: read_viewport(data),
        })
    }

    fn same_element(&self, other: &Self) -> bool {
        if let (Some(left), Some(right)) = (&self.selection_id, &other.selection_id) {
            left == right
        } else {
            self.selector == other.selector
        }
    }
}

#[derive(Clone)]
struct Pin {
    id: String,
    number: u64,
    rect: Rect,
    selection_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq)]
enum Badge {
    Draft,
    Retained(String),
}

#[derive(Default)]
struct PinPress(Option<Badge>);

impl PinPress {
    fn begin(&mut self, badge: Option<Badge>) -> bool {
        self.0 = badge;
        self.0.is_some()
    }

    // The outer option indicates that the badge owned the gesture, even if
    // the pointer moved away or the geometry changed before release.
    fn end(&mut self, badge: Option<Badge>) -> Option<Option<String>> {
        self.0.take().map(|pressed| match badge {
            Some(Badge::Retained(id)) if pressed == Badge::Retained(id.clone()) => Some(id),
            _ => None,
        })
    }
}

#[derive(Default)]
pub(super) struct Highlight {
    hover: Option<Target>,
    selected: Vec<Target>,
    pins: Vec<Pin>,
    viewport: Option<(u32, u32)>,
    draft_number: Option<u64>,
}

impl Highlight {
    fn has_selection(&self) -> bool {
        !self.selected.is_empty()
    }

    pub(super) fn apply(&mut self, data: &Value, inspecting: bool) {
        match data["kind"].as_str() {
            Some("hover") if inspecting => self.hover = Target::read(data),
            Some("pick") if inspecting => {
                if let Some(target) = Target::read(data) {
                    if data["additive"] != true {
                        self.selected.clear();
                    }
                    self.selected.retain(|other| !other.same_element(&target));
                    self.selected.push(target);
                    self.hover = None;
                }
            }
            Some("leave") => self.hover = None,
            Some("clear") => {
                self.hover = None;
                self.selected.clear();
            }
            _ => {}
        }
    }

    pub(super) fn update_annotations(&mut self, data: &Value) {
        self.viewport = read_viewport(data);
        self.draft_number = data["nextNumber"].as_u64().filter(|number| *number > 0);
        self.selected = data["selected"]
            .as_array()
            .into_iter()
            .flatten()
            .take(64)
            .filter_map(|item| {
                Some(Target {
                    rect: read_rect(&item["rect"])?,
                    selector: Some(item["selector"].as_str()?.to_owned()),
                    selection_id: item["selectionId"].as_str().map(str::to_owned),
                    label: String::new(),
                    viewport: self.viewport,
                })
            })
            .collect();
        self.pins = data["pins"]
            .as_array()
            .into_iter()
            .flatten()
            .take(64)
            .filter_map(|item| {
                let id = item["id"].as_str()?;
                let number = item["number"].as_u64()?;
                (!id.is_empty() && id.len() <= 512 && number > 0).then_some(Pin {
                    id: id.to_owned(),
                    number,
                    rect: read_rect(&item["rect"])?,
                    selection_id: item["selectionId"].as_str().map(str::to_owned),
                })
            })
            .collect();
    }

    fn badges(
        &self,
        page: Bounds<Pixels>,
        viewport: Viewport,
    ) -> Vec<(Option<&str>, u64, Bounds<Pixels>)> {
        let mut result: Vec<(Option<&str>, u64, Bounds<Pixels>)> = Vec::new();
        let pins = self
            .pins
            .iter()
            .filter(|_| matches_viewport(self.viewport, viewport));
        let draft = self.selected.first().filter(|target| {
            matches_viewport(target.viewport, viewport)
                && !self.pins.iter().any(|pin| {
                    if pin.selection_id.is_some() {
                        pin.selection_id == target.selection_id
                    } else {
                        project(pin.rect, page, viewport) == project(target.rect, page, viewport)
                    }
                })
        });
        let next = self.draft_number.unwrap_or_else(|| {
            self.pins
                .iter()
                .map(|pin| pin.number)
                .max()
                .unwrap_or(0)
                .saturating_add(1)
        });
        for (id, number, rect) in pins
            .map(|pin| (Some(pin.id.as_str()), pin.number, pin.rect))
            .chain(draft.map(|target| (None, next, target.rect)))
        {
            let visible = project(rect, page, viewport).intersect(&page);
            if visible.is_empty() {
                continue;
            }
            let width = px(23.) + px(6.) * number.ilog10() as f32;
            let height = px(23.);
            if page.size.width < width || page.size.height < height {
                continue;
            }
            let x = (visible.right() + px(3.)).min(page.right() - width);
            let row = height + px(3.);
            let start = visible.top().min(page.bottom() - height);
            // Shared placement for paint and input. Coincident anchors stack
            // their badges so every retained note still has a click target.
            let bounds = (0..=result.len())
                .flat_map(|offset| {
                    let dy = row * offset as f32;
                    [start + dy, start - dy]
                })
                .filter(|y| *y >= page.top() && *y + height <= page.bottom())
                .map(|y| Bounds::new(point(x, y), size(width, height)))
                .find(|bounds| !result.iter().any(|(_, _, other)| other.intersects(bounds)));
            if let Some(bounds) = bounds {
                result.push((id, number, bounds));
            }
        }
        result
    }

    fn pin_at(
        &self,
        position: Point<Pixels>,
        page: Bounds<Pixels>,
        viewport: Viewport,
    ) -> Option<Badge> {
        self.badges(page, viewport)
            .into_iter()
            .find(|(_, _, bounds)| bounds.contains(&position))
            .map(|(id, _, _)| id.map_or(Badge::Draft, |id| Badge::Retained(id.to_owned())))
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
                                    cx.drop_image(old.image, None);
                                }
                            }
                            super::FrameUpdate::Clear => {
                                if let Some(old) = surface.frame.take() {
                                    cx.drop_image(old.image, None);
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
            pin_press: PinPress::default(),
            over_pin: false,
            in_page: false,
            browsing: false,
            was_inspecting: false,
        }
    }

    pub(super) fn release_frame(&mut self, window: &mut Window) {
        if let Some(frame) = self.frame.take() {
            let _ = window.drop_image(frame.image);
        }
    }

    pub(super) fn focus(&self, window: &mut Window, cx: &mut Context<Self>) {
        self.focus.focus(window, cx);
        cx.notify();
    }

    fn pin_at(&self, position: Point<Pixels>) -> Option<Badge> {
        if self.frame.is_none()
            || !self.session.inspecting()
            || self.browsing
            || self.session.region.load(Relaxed)
            || self.drag.is_some()
        {
            return None;
        }
        let (page, viewport) = self.target.get()?;
        self.session
            .highlight
            .lock()
            .unwrap()
            .pin_at(position, page, viewport)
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
            && !self.session.highlight.lock().unwrap().has_selection();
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
        let css_size = frame.as_ref().map(|frame| frame.css_size);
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
        self.over_pin = matches!(
            self.pin_at(window.mouse_position()),
            Some(Badge::Retained(_))
        );
        let region = self.drag.map(|(start, end)| region_rect(start, end));

        let mut view = div()
            .id(SharedString::from(self.session.key.clone()))
            .size_full()
            .overflow_hidden()
            .bg(rgb(0x14161a))
            .track_focus(&self.focus)
            .key_context("Browser")
            .on_any_mouse_down(cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                if ev.button == MouseButton::Left {
                    let pin = this.pin_at(ev.position);
                    if this.pin_press.begin(pin) {
                        this.leave_page();
                        cx.stop_propagation();
                        return;
                    }
                }
                if !this.session.highlight.lock().unwrap().has_selection() || this.browsing {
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
                let badge = this.pin_at(ev.position);
                let over_pin = matches!(badge, Some(Badge::Retained(_)));
                if this.over_pin != over_pin {
                    this.over_pin = over_pin;
                    cx.notify();
                }
                if badge.is_some() || this.pin_press.0.is_some() {
                    this.leave_page();
                    return;
                }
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
                    this.over_pin = false;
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
                            .input("key", json!({"kind":"down","key":stroke.key,"modifiers":modifiers(stroke.modifiers)}));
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
            view.style().mouse_cursor = Some(if !selecting_region && self.over_pin {
                CursorStyle::PointingHand
            } else {
                CursorStyle::Crosshair
            });
        }
        view = view.on_mouse_up_out(
            MouseButton::Left,
            cx.listener(|this, ev: &MouseUpEvent, _, cx| {
                let _ = this.pin_press.end(None);
                if this.drag.is_some() {
                    this.region_pointer("up", ev.position, true, cx);
                }
            }),
        );
        for button in [MouseButton::Left, MouseButton::Middle, MouseButton::Right] {
            view = view.on_mouse_up(
                button,
                cx.listener(|this, ev: &MouseUpEvent, _, cx| {
                    if ev.button == MouseButton::Left {
                        let pin = this.pin_at(ev.position);
                        if let Some(open) = this.pin_press.end(pin) {
                            if let Some(id) = open {
                                this.session.touched();
                                this.session.event("annotation-open", json!({"id":id}));
                            }
                            cx.stop_propagation();
                            return;
                        }
                    }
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
                    let width = f32::from(bounds.size.width)
                        .round()
                        .clamp(1., MAX_CSS_WIDTH as f32) as u32;
                    let height = f32::from(bounds.size.height)
                        .round()
                        .clamp(1., MAX_CSS_HEIGHT as f32) as u32;
                    let viewport = Viewport {
                        width,
                        height,
                        scale,
                    };
                    // Input and overlays follow the CSS viewport of the frame
                    // still on screen, not the bitmap or pending resize size.
                    let shown_viewport = css_size.map_or(viewport, |(width, height)| Viewport {
                        width,
                        height,
                        scale,
                    });
                    let fit = css_size.map_or(bounds, |(width, height)| {
                        contained(bounds, width as f32, height as f32)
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
                            frame.image.clone(),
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
                        let highlight = paint_session.highlight.lock().unwrap();
                        window.with_content_mask(Some(ContentMask { bounds: fit }), |window| {
                            for target in highlight
                                .selected
                                .iter()
                                .filter(|target| matches_viewport(target.viewport, viewport))
                            {
                                paint_highlight(target, true, fit, viewport, window);
                            }
                            if let Some(hover) = highlight
                                .hover
                                .as_ref()
                                .filter(|target| matches_viewport(target.viewport, viewport))
                            {
                                // A hover over a selected element contributes only its label.
                                let already_outlined = highlight
                                    .selected
                                    .iter()
                                    .any(|target| target.same_element(hover));
                                if !already_outlined {
                                    paint_highlight(hover, false, fit, viewport, window);
                                }
                                paint_hover_label(hover, fit, viewport, window, cx);
                            }
                            for (_, number, badge) in highlight.badges(fit, viewport) {
                                paint_pin(number, badge, window, cx);
                            }
                        });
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
    let height = px(17.);
    let width = (text_width + px(10.)).min(page.size.width);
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

const ANNOTATION_BLUE: u32 = 0x3894d5;

fn paint_highlight(
    target: &Target,
    selected: bool,
    page: Bounds<Pixels>,
    viewport: Viewport,
    window: &mut Window,
) {
    let outline = project(target.rect, page, viewport);
    if outline.intersect(&page).is_empty() {
        return;
    }
    // Clip, don't redraw a border at the edge of the viewport if the real
    // element continues past it.
    window.paint_quad(quad(
        outline,
        px(0.),
        rgba(0),
        px(if selected { 2. } else { 1. }),
        rgb(ANNOTATION_BLUE),
        BorderStyle::Solid,
    ));
}

fn label_line(text: String, font_size: Pixels, window: &Window) -> ShapedLine {
    let run = TextRun {
        len: text.len(),
        font: font("Geist Mono"),
        color: rgb(0xffffff).into(),
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    window
        .text_system()
        .shape_line(text.into(), font_size, &[run], None)
}

fn paint_hover_label(
    target: &Target,
    page: Bounds<Pixels>,
    viewport: Viewport,
    window: &mut Window,
    cx: &mut App,
) {
    let visible = project(target.rect, page, viewport).intersect(&page);
    if visible.is_empty()
        || target.label.is_empty()
        || page.size.height < px(17.)
        || page.size.width < px(24.)
    {
        return;
    }
    let line = label_line(target.label.clone(), px(10.), window);
    let badge = label_bounds(visible, page, line.width);
    window.paint_quad(quad(
        badge,
        px(3.),
        rgb(0x226ca3),
        px(0.),
        rgb(0x226ca3),
        BorderStyle::Solid,
    ));
    let inset = Bounds::new(
        badge.origin + point(px(5.), px(0.)),
        size(badge.size.width - px(10.), badge.size.height),
    );
    window.with_content_mask(Some(ContentMask { bounds: inset }), |window| {
        let _ = line.paint(
            inset.origin,
            inset.size.height,
            TextAlign::Left,
            None,
            window,
            cx,
        );
    });
}

fn paint_pin(number: u64, bounds: Bounds<Pixels>, window: &mut Window, cx: &mut App) {
    window.paint_quad(quad(
        bounds,
        px(11.5),
        rgb(ANNOTATION_BLUE),
        px(2.),
        rgb(0xffffff),
        BorderStyle::Solid,
    ));
    let line = label_line(number.to_string(), px(11.), window);
    let origin = bounds.origin + point((bounds.size.width - line.width) / 2., px(0.));
    let _ = line.paint(
        origin,
        bounds.size.height,
        TextAlign::Left,
        None,
        window,
        cx,
    );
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
        Badge, Highlight, Rect, Viewport, contained, drag_started, label_bounds, project,
        region_rect,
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
            point(px(72.), px(41.))
        );
        let target = Bounds::new(point(px(28.), px(80.)), size(px(40.), px(30.)));
        assert_eq!(
            label_bounds(target, page, px(28.)).origin,
            point(px(28.), px(60.))
        );
    }

    #[test]
    fn inspector_keeps_its_selected_outline_separate_from_hover() {
        let mut highlight = Highlight::default();
        let pick = |kind, x| json!({"kind":kind,"label":"button#example","element":{"rect":{"x":x,"y":4,"width":120,"height":20}}});
        highlight.apply(&pick("hover", 8), true);
        assert_eq!(highlight.hover.as_ref().unwrap().label, "button#example");
        highlight.apply(&pick("pick", 8), true);
        highlight.apply(&json!({"kind":"leave"}), true);
        assert!(highlight.hover.is_none());
        highlight.apply(&pick("hover", 22), true);
        assert_eq!(highlight.hover.as_ref().unwrap().rect.x, 22.);
        assert_eq!(highlight.selected[0].rect.x, 8.);
        highlight.apply(&json!({"kind":"clear"}), true);
        highlight.apply(&pick("pick", 8), false);
        assert!(!highlight.has_selection() && highlight.hover.is_none());
    }

    #[test]
    fn annotation_geometry_replaces_individual_outlines_and_moves_pin_hitboxes() {
        let mut highlight = Highlight::default();
        let viewport = Viewport {
            width: 200,
            height: 100,
            scale: 1.,
        };
        let page = Bounds::new(point(px(10.), px(20.)), size(px(200.), px(100.)));
        let item = |selector, x, y| json!({"selector":selector,"rect":{"x":x,"y":y,"width":36,"height":18}});
        let leaf = item("#leaf", 30, 35);
        highlight.apply(&json!({"kind":"pick","element":leaf}), true);
        let draft_badges = highlight.badges(page, viewport);
        assert_eq!(draft_badges.len(), 1);
        assert_eq!(draft_badges[0].1, 1);
        assert_eq!(
            highlight.pin_at(draft_badges[0].2.center(), page, viewport),
            Some(Badge::Draft)
        );
        let other = item("#other", 130, 55);
        highlight.apply(
            &json!({"kind":"pick","additive":true,"element":other}),
            true,
        );
        assert_eq!(highlight.selected.len(), 2);
        assert_eq!(highlight.selected[0].rect.x, 30.);
        assert_eq!(highlight.selected[1].rect.x, 130.);

        let geometry = |y| {
            json!({
                "viewport":{"width":200,"height":100},
                "selected":[item("#leaf", 30, y), item("#other", 130, 55)],
                "pins":[
                    {"id":"first","number":1,"rect":item("#leaf", 30, y)["rect"]},
                    {"id":"second","number":2,"rect":item("#other", 130, 55)["rect"]},
                ]
            })
        };
        highlight.update_annotations(&geometry(35));
        let pin_bounds = highlight.badges(page, viewport);
        assert_eq!(pin_bounds.len(), 2);
        let first = pin_bounds[0].2.center();
        assert!(first.x > px(76.)); // The element ends at x=76 after projection.
        assert_eq!(
            highlight.pin_at(first, page, viewport),
            Some(Badge::Retained("first".into()))
        );
        assert_eq!(
            highlight.pin_at(pin_bounds[1].2.center(), page, viewport),
            Some(Badge::Retained("second".into()))
        );
        highlight.update_annotations(&geometry(0));
        assert_eq!(highlight.selected[0].rect.y, 0.);
        assert!(highlight.pin_at(first, page, viewport).is_none());
        assert!(
            highlight
                .badges(
                    page,
                    Viewport {
                        width: 180,
                        ..viewport
                    }
                )
                .is_empty()
        );
        highlight.update_annotations(&json!({"pins":[],"selected":[]}));
        assert!(!highlight.has_selection() && highlight.badges(page, viewport).is_empty());
    }

    #[test]
    fn pins_on_the_same_right_edge_keep_distinct_click_targets() {
        let mut highlight = Highlight::default();
        let viewport = Viewport {
            width: 200,
            height: 100,
            scale: 1.,
        };
        let page = Bounds::new(point(px(0.), px(0.)), size(px(200.), px(100.)));
        let rect = json!({"x":175,"y":20,"width":25,"height":18});
        highlight.update_annotations(&json!({"pins":[
            {"id":"a","number":3,"rect":rect},
            {"id":"b","number":4,"rect":rect}
        ]}));
        let badges = highlight.badges(page, viewport);
        assert_eq!(badges.len(), 2);
        assert!(!badges[0].2.intersects(&badges[1].2));
        assert_eq!(badges[0].2.right(), page.right());
        assert_eq!(
            highlight.pin_at(badges[1].2.center(), page, viewport),
            Some(Badge::Retained("b".into()))
        );
    }

    #[test]
    fn pin_gesture_only_opens_the_badge_pressed_and_consumes_a_missed_release() {
        let mut press = super::PinPress::default();
        let first = Badge::Retained("first".into());
        let second = Badge::Retained("second".into());
        assert!(press.begin(Some(first.clone())));
        assert_eq!(press.end(Some(second.clone())), Some(None));
        assert_eq!(press.end(Some(first)), None);
        assert!(press.begin(Some(second.clone())));
        assert_eq!(press.end(Some(second)), Some(Some("second".into())));
        assert!(press.begin(Some(Badge::Draft)));
        assert_eq!(press.end(Some(Badge::Draft)), Some(None));
    }

    #[test]
    fn only_the_visible_document_can_redraw_annotations_without_touching_its_raster() {
        use super::super::{FrameUpdate, get, release, select};

        let session = get(1473, "annotation-native-test").unwrap();
        select(&session, true);
        let url = "http://localhost:4215/annotations";
        session.event("state", json!({"url":url,"inspecting":true}));
        let _ = session.frames.1.try_recv();
        let _ = session.events.1.try_recv();
        let mut overlay = json!({"url":url,"pins":[],"selected":[{
            "selector":"#current","rect":{"x":10,"y":20,"width":30,"height":40}
        }]});
        session.event("annotations", overlay.clone());
        assert!(session.highlight.lock().unwrap().has_selection());
        assert!(matches!(
            session.frames.1.try_recv(),
            Ok(FrameUpdate::Redraw)
        ));
        assert!(session.events.1.try_recv().is_err());

        session.event("state", json!({"url":url,"inspecting":true,"loading":true}));
        session.event("annotations", overlay.clone());
        assert!(!session.highlight.lock().unwrap().has_selection());
        session.event("state", json!({"url":url,"inspecting":true}));
        overlay["url"] = json!("http://localhost:4215/stale");
        session.event("annotations", overlay.clone());
        assert!(!session.highlight.lock().unwrap().has_selection());
        session.update_visibility(false);
        overlay["url"] = json!(url);
        session.event("annotations", overlay);
        assert!(!session.highlight.lock().unwrap().has_selection());
        release(&session);
    }
}
