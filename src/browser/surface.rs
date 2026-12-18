use super::{DEVTOOLS_SUFFIX, Frame, MAX_CSS_HEIGHT, MAX_CSS_WIDTH, Rect, Session, Viewport};
use gpui::{prelude::*, *};
use serde_json::{Value, json};
use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    ops::Range,
    rc::Rc,
    sync::{Arc, atomic::Ordering::Relaxed},
};

#[derive(Default)]
struct LabelCache {
    color: Option<Hsla>,
    hover: Option<(String, ShapedLine)>,
    pins: HashMap<u64, ShapedLine>,
    ruler_size_bits: u32,
    ruler_ticks: HashMap<u32, ShapedLine>,
}

impl LabelCache {
    fn sync_color(&mut self, color: Hsla) {
        if self.color != Some(color) {
            self.color = Some(color);
            self.hover = None;
            self.pins.clear();
        }
    }

    fn ruler_tick(&mut self, css: u32, font_size: Pixels, color: Hsla, window: &Window) -> &ShapedLine {
        let bits = f32::from(font_size).to_bits();
        if self.ruler_size_bits != bits {
            self.ruler_size_bits = bits;
            self.ruler_ticks.clear();
        }
        if self.ruler_ticks.len() >= 128 && !self.ruler_ticks.contains_key(&css) {
            self.ruler_ticks.clear();
        }
        self.ruler_ticks
            .entry(css)
            .or_insert_with(|| colored_label_line(css.to_string(), font_size, color, window))
    }

    fn hover_line(&mut self, text: &str, color: Hsla, window: &Window) -> &ShapedLine {
        self.sync_color(color);
        let matches = self
            .hover
            .as_ref()
            .is_some_and(|(cached, _)| cached == text);
        if !matches {
            let line = label_line(text.to_owned(), px(11.), color, window);
            self.hover = Some((text.to_owned(), line));
        }
        &self.hover.as_ref().unwrap().1
    }

    fn pin_line(&mut self, number: u64, color: Hsla, window: &Window) -> &ShapedLine {
        self.sync_color(color);
        if self.pins.len() >= 128 && !self.pins.contains_key(&number) {
            self.pins.clear();
        }
        self.pins
            .entry(number)
            .or_insert_with(|| label_line(number.to_string(), px(11.), color, window))
    }
}

pub(super) struct Surface {
    session: Arc<Session>,
    dock: bool,
    frame: Option<Frame>,
    // Keep replaced frames alive across one render/present cycle so cached scenes or
    // render_to_image never reference an already-removed GPU atlas texture (black flash).
    pending_drop: Vec<Arc<RenderImage>>,
    deferred_drop: Vec<Arc<RenderImage>>,
    focus: FocusHandle,
    marked: String,
    target: Rc<Cell<Option<(Bounds<Pixels>, Bounds<Pixels>, Viewport)>>>,
    labels: Rc<RefCell<LabelCache>>,
    cached_ink: Option<(Rc<crate::settings::Theme>, Ink)>,
    last_move: Option<(u32, u32, Option<MouseButton>, Modifiers, (u32, u32))>,
    device_size: Option<(u32, u32)>,
    drag: Option<(Point<f32>, Point<f32>)>,
    inspect_press: Option<Point<f32>>,
    pin_press: PinPress,
    over_pin: bool,
    in_page: bool,
    // Only a down delivered to the page may capture a drag or its release.
    page_buttons: Vec<MouseButton>,
    #[cfg(target_os = "linux")]
    page_keys: super::cef_linux::PageModifiers,
    browsing: bool,
    was_inspecting: bool,
    #[cfg(target_os = "windows")]
    native_hwnd: isize,
    #[cfg(target_os = "macos")]
    native_host_view: usize,
    #[cfg(any(target_os = "windows", target_os = "macos"))]
    had_native_focus: bool,
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    blur_hooked: bool,
    #[cfg(target_os = "windows")]
    wheel_units: (f32, f32),
    #[cfg(windows)]
    wheel_remainder: super::native_common::WheelRemainder,
}

/// The overlay's colours, read from the theme's inspect tokens on every render so light and dark
/// both follow it. Themes without those tokens stand in as the mods' look.js does: the accent for
/// outlines and labels, ansi4 for regions.
#[derive(Clone, Copy)]
struct Ink {
    hover: Hsla,
    selected: Hsla,
    fill: Hsla,
    label: Hsla,
    label_text: Hsla,
    region: Hsla,
    stage: Hsla,
    frame: Hsla,
}

impl Ink {
    fn from_theme(theme: &crate::settings::Theme) -> Self {
        let get = |name: &str| theme.get(name).and_then(|value| crate::settings::parse_hex(value));
        let accent = get("accent").unwrap_or_else(|| rgb(0x8f7bff).into());
        let token = |name: &str, fallback: Hsla| get(name).unwrap_or(fallback);
        Self {
            hover: token("inspect_hover_outline", accent),
            selected: token("inspect_selected_outline", accent),
            fill: token("inspect_fill", accent.opacity(0.16)),
            label: token("inspect_label_bg", accent),
            label_text: token("inspect_label_text", get("accent_foreground").unwrap_or_else(white)),
            region: token("inspect_region", get("ansi4").unwrap_or(accent)),
            stage: get("well").or_else(|| get("canvas")).unwrap_or_else(black),
            frame: get("hover_strong").or_else(|| get("border")).unwrap_or(accent),
        }
    }
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum GuideAxis {
    Horizontal,
    Vertical,
}

#[derive(Default)]
pub(super) struct RulerGuides {
    press: Option<(GuideAxis, Point<Pixels>, bool)>,
    horizontal: Option<f32>,
    vertical: Option<f32>,
}

impl RulerGuides {
    fn begin(&mut self, position: Point<Pixels>, css: Point<f32>) -> bool {
        let axis = match (css.x < 12., css.y < 12.) {
            (false, true) => GuideAxis::Horizontal,
            (true, false) => GuideAxis::Vertical,
            _ => return false,
        };
        self.press = Some((axis, position, false));
        true
    }

    fn move_to(&mut self, position: Point<Pixels>, css: Point<f32>) -> bool {
        let Some((axis, start, dragging)) = &mut self.press else {
            return false;
        };
        let (distance, value, guide) = match axis {
            GuideAxis::Horizontal => (position.y - start.y, css.y, &mut self.horizontal),
            GuideAxis::Vertical => (position.x - start.x, css.x, &mut self.vertical),
        };
        *dragging |= f32::from(distance).abs() >= 4.;
        if *dragging {
            *guide = Some(value);
        }
        true
    }

    fn end(&mut self) -> Option<bool> {
        self.press.take().map(|(_, _, dragged)| dragged)
    }
}

#[derive(Clone)]
struct Target {
    rect: Rect,
    label: String,
    selector: Option<String>,
    selection_id: Option<String>,
    viewport: Option<(u32, u32)>,
}

pub(super) fn read_rect(r: &Value) -> Option<Rect> {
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
    #[cfg(test)]
    pub(super) fn first_pin_y(&self) -> Option<f32> {
        self.pins.first().map(|pin| pin.rect.y)
    }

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
        if self.pins.is_empty() && self.selected.is_empty() {
            return None;
        }
        self.badges(page, viewport)
            .into_iter()
            .find(|(_, _, bounds)| bounds.contains(&position))
            .map(|(id, _, _)| id.map_or(Badge::Draft, |id| Badge::Retained(id.to_owned())))
    }
}

impl Surface {
    pub(super) fn new(session: Arc<Session>, dock: bool, cx: &mut Context<Self>) -> Self {
        let receiver = if dock { &session.dock.frames.1 } else { &session.frames.1 }.clone();
        cx.spawn(async move |this, cx| {
            while let Ok(event) = receiver.recv().await {
                if this
                    .update(cx, |surface, cx| {
                        match event {
                            super::FrameUpdate::Image(frame) => {
                                if let Some(old) = surface.frame.replace(frame) {
                                    surface.pending_drop.push(old.image);
                                }
                            }
                            super::FrameUpdate::Clear => {
                                if let Some(old) = surface.frame.take() {
                                    surface.pending_drop.push(old.image);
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
            dock,
            frame: None,
            pending_drop: Vec::new(),
            deferred_drop: Vec::new(),
            focus: cx.focus_handle(),
            marked: String::new(),
            target: Default::default(),
            labels: Default::default(),
            cached_ink: None,
            last_move: None,
            device_size: None,
            drag: None,
            inspect_press: None,
            pin_press: PinPress::default(),
            over_pin: false,
            in_page: false,
            page_buttons: Vec::new(),
            #[cfg(target_os = "linux")]
            page_keys: Default::default(),
            browsing: false,
            was_inspecting: false,
            #[cfg(target_os = "windows")]
            native_hwnd: 0,
            #[cfg(target_os = "macos")]
            native_host_view: 0,
            #[cfg(any(target_os = "windows", target_os = "macos"))]
            had_native_focus: false,
            #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
            blur_hooked: false,
            #[cfg(target_os = "windows")]
            wheel_units: super::webview2::wheel_scroll_units(),
            #[cfg(windows)]
            wheel_remainder: Default::default(),
        }
    }

    pub(super) fn release_frame(&mut self, window: &mut Window) {
        #[cfg(target_os = "linux")]
        self.page_keys.update(&self.session, self.dock, Modifiers::default());
        self.cancel_page_drag();
        self.leave_page();
        #[cfg(target_os = "windows")]
        if self.had_native_focus {
            self.had_native_focus = false;
            super::webview2::return_focus_to_host(self.native_hwnd);
        }
        #[cfg(target_os = "macos")]
        if self.had_native_focus {
            self.had_native_focus = false;
            super::webkit_macos::return_focus_to_host(self.native_host_view);
        }
        if let Some(frame) = self.frame.take() {
            let _ = window.drop_image(frame.image);
        }
        for image in self.pending_drop.drain(..).chain(self.deferred_drop.drain(..)) {
            let _ = window.drop_image(image);
        }
    }

    #[cfg(target_os = "macos")]
    fn ensure_blur_hook(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(h) = super::webkit_macos::window_host_view(window) {
            self.native_host_view = h;
        }
        if !self.blur_hooked {
            self.blur_hooked = true;
            cx.on_blur(&self.focus, window, |this, _, _| {
                if std::mem::take(&mut this.browsing) {
                    this.session
                        .input("key", json!({"kind":"up","key":"space"}));
                }
                this.had_native_focus = false;
                super::webkit_macos::return_focus_to_host(this.native_host_view);
            })
            .detach();
        }
    }

    #[cfg(target_os = "windows")]
    fn ensure_blur_hook(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if let Some(h) = super::webview2::window_hwnd(window) {
            self.native_hwnd = h;
        }
        if !self.blur_hooked {
            self.blur_hooked = true;
            cx.on_blur(&self.focus, window, |this, _, _| {
                if std::mem::take(&mut this.browsing) {
                    this.session
                        .input("key", json!({"kind":"up","key":"space"}));
                }
                this.had_native_focus = false;
                super::webview2::return_focus_to_host(this.native_hwnd);
            })
            .detach();
        }
    }

    #[cfg(target_os = "linux")]
    fn ensure_blur_hook(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        if self.blur_hooked {
            return;
        }
        self.blur_hooked = true;
        cx.on_focus(&self.focus, window, |this, _, _| {
            super::cef_linux::set_focus(&this.session, this.dock, true);
        }).detach();
        cx.on_blur(&self.focus, window, |this, _, _| {
            this.page_keys.update(&this.session, this.dock, Modifiers::default());
            if std::mem::take(&mut this.browsing) {
                this.session.input("key", json!({"kind":"up","key":"space"}));
            }
            // Keep the page's open menu while a Design note has the keyboard.
            if this.dock || !this.session.inspecting() {
                super::cef_linux::set_focus(&this.session, this.dock, false);
            }
        }).detach();
        cx.observe_window_activation(window, |this, window, _| {
            if this.focus.is_focused(window) {
                let active = window.is_window_active();
                if !active {
                    this.page_keys.update(&this.session, this.dock, Modifiers::default());
                }
                super::cef_linux::set_focus(&this.session, this.dock, active);
            }
        }).detach();
    }

    pub(super) fn focus(&mut self, window: &mut Window, cx: &mut Context<Self>) {
        #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
        self.ensure_blur_hook(window, cx);
        self.focus.focus(window, cx);
        #[cfg(any(target_os = "windows", target_os = "macos"))]
        let can_native_focus = self.session.shown.load(Relaxed)
            && window.is_window_active()
            && (self.dock
                || (!self.session.region.load(Relaxed)
                    && (cfg!(target_os = "macos")
                        || !self.session.inspecting() && !self.browsing)));
        #[cfg(target_os = "windows")]
        if super::webview2::is_enabled() {
            if can_native_focus {
                super::webview2::focus_surface(&self.session.key, self.dock);
                self.had_native_focus = true;
            } else {
                self.had_native_focus = false;
                super::webview2::return_focus_to_host(self.native_hwnd);
            }
        }
        #[cfg(target_os = "macos")]
        if super::webkit_macos::is_enabled() {
            if can_native_focus {
                self.had_native_focus =
                    super::webkit_macos::focus_surface(&self.session.key, self.dock);
            } else {
                self.had_native_focus = false;
                super::webkit_macos::return_focus_to_host(self.native_host_view);
            }
        }
        cx.notify();
    }

    fn has_content(&self) -> bool {
        if self.frame.is_some() {
            return true;
        }
        #[cfg(target_os = "windows")]
        if super::webview2::is_enabled() {
            return super::webview2::surface_ready(&self.session.key, self.dock);
        }
        #[cfg(target_os = "macos")]
        if super::webkit_macos::is_enabled() {
            return super::webkit_macos::surface_ready(&self.session.key, self.dock);
        }
        #[cfg(target_os = "linux")]
        if super::cef_linux::is_enabled() {
            return super::cef_linux::surface_ready(&self.session.key, self.dock);
        }
        false
    }

    fn pin_at(&self, position: Point<Pixels>) -> Option<Badge> {
        if self.dock || !self.has_content()
            || !self.session.inspecting()
            || self.browsing
            || self.session.region.load(Relaxed)
            || self.drag.is_some()
        {
            return None;
        }
        let (page, clip, viewport) = self.target.get()?;
        if !clip.contains(&position) {
            return None;
        }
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
        if self.dock {
            return false;
        }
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
        let Some((bounds, clip, viewport)) = self.target.get() else {
            return explicit;
        };
        if kind == "down" && !clip.contains(&position) {
            return explicit;
        }
        let position = point(
            position.x.clamp(clip.origin.x, clip.origin.x + clip.size.width),
            position.y.clamp(clip.origin.y, clip.origin.y + clip.size.height),
        );
        let position = surface_point(position, bounds, viewport);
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
                        self.session.event("region", json!({
                            "implicit":!explicit,
                            "rect":{"x":rect.x,"y":rect.y,"width":rect.width,"height":rect.height},
                            "viewport":{"width":viewport.width,"height":viewport.height},
                        }));
                    }
                }
            }
            _ => {}
        }
        cx.notify();
        true
    }

    fn ink(&mut self) -> Ink {
        let theme = crate::settings::theme();
        if let Some((cached, ink)) = &self.cached_ink
            && Rc::ptr_eq(cached, &theme)
        {
            return *ink;
        }
        let ink = Ink::from_theme(&theme);
        self.cached_ink = Some((theme, ink));
        ink
    }

    #[cfg(target_os = "windows")]
    fn native_mouse_vk(&self, state: Modifiers) -> u32 {
        use super::webview2_com::*;
        let mut vk = VK_NONE;
        if state.shift {
            vk |= VK_SHIFT;
        }
        if state.control {
            vk |= VK_CONTROL;
        }
        for button in &self.page_buttons {
            match button {
                MouseButton::Left => vk |= VK_LEFT_BUTTON,
                MouseButton::Right => vk |= VK_RIGHT_BUTTON,
                MouseButton::Middle => vk |= VK_MIDDLE_BUTTON,
                _ => {}
            }
        }
        vk
    }

    #[cfg(target_os = "windows")]
    fn send_native_wheel(
        &mut self,
        position: Point<Pixels>,
        state: Modifiers,
        delta: ScrollDelta,
    ) -> bool {
        use super::webview2_com::*;
        if !super::webview2::is_enabled() {
            return false;
        }
        let Some((bounds, clip, viewport)) = self.target.get() else {
            return false;
        };
        if !clip.contains(&position) {
            return false;
        }
        let vk = self.native_mouse_vk(state);
        let (dx, dy) = match delta {
            ScrollDelta::Lines(p) => self.wheel_remainder.accumulate(
                -p.x / self.wheel_units.0 * 120.0, p.y / self.wheel_units.1 * 120.0,
            ),
            ScrollDelta::Pixels(p) => self.wheel_remainder.accumulate(
                -f32::from(p.x) * 1.2, f32::from(p.y) * 1.2,
            ),
        };
        if dx == 0 && dy == 0 {
            return true;
        }
        let mut sent = false;
        if dy != 0 {
            sent |= super::webview2::send_mouse(
                &self.session.key,
                self.dock,
                MOUSE_WHEEL,
                vk,
                dy as u32,
                position,
                bounds,
                viewport.scale,
            );
        }
        if dx != 0 {
            sent |= super::webview2::send_mouse(
                &self.session.key,
                self.dock,
                MOUSE_HORIZONTAL_WHEEL,
                vk,
                dx as u32,
                position,
                bounds,
                viewport.scale,
            );
        }
        sent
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
        let Some((bounds, clip, viewport)) = self.target.get() else {
            return;
        };
        let passing = !self.dock && self.browsing;
        let state = page_modifiers(state, passing);
        let captured = button.is_some_and(|b| self.page_buttons.contains(&b));
        let page_input = self.dock || !self.session.inspecting() || passing;
        if kind == "up" && page_input && !captured {
            return;
        }
        if clip.contains(&position) {
            self.in_page = true;
        } else if !captured {
            self.leave_page();
            return;
        }
        if kind == "down" && page_input && !captured
            && let Some(b @ (MouseButton::Left | MouseButton::Middle | MouseButton::Right)) = button
        {
            self.page_buttons.push(b);
        }
        if kind == "up" {
            self.page_buttons.retain(|b| Some(*b) != button);
        }
        self.send_pointer(kind, position, button, state, click_count, wheel, bounds, viewport);
        if kind == "up" && !clip.contains(&position) {
            self.leave_page();
        }
    }

    fn send_pointer(
        &mut self,
        kind: &str,
        position: Point<Pixels>,
        button: Option<MouseButton>,
        state: Modifiers,
        click_count: usize,
        wheel: (f32, f32),
        bounds: Bounds<Pixels>,
        viewport: Viewport,
    ) {
        #[cfg(target_os = "windows")]
        if super::webview2::is_enabled()
            && (self.dock || !self.session.inspecting() || self.browsing)
        {
            use super::webview2_com::*;
            let double_click = click_count >= 2 && click_count % 2 == 0;
            let ev_kind = match (kind, button) {
                ("move", _) => Some(MOUSE_MOVE),
                ("down", Some(MouseButton::Left)) => {
                    Some(if double_click { MOUSE_LEFT_DOUBLE_CLICK } else { MOUSE_LEFT_DOWN })
                }
                ("up", Some(MouseButton::Left)) => Some(MOUSE_LEFT_UP),
                ("down", Some(MouseButton::Right)) => {
                    Some(if double_click { MOUSE_RIGHT_DOUBLE_CLICK } else { MOUSE_RIGHT_DOWN })
                }
                ("up", Some(MouseButton::Right)) => Some(MOUSE_RIGHT_UP),
                ("down", Some(MouseButton::Middle)) => {
                    Some(if double_click { MOUSE_MIDDLE_DOUBLE_CLICK } else { MOUSE_MIDDLE_DOWN })
                }
                ("up", Some(MouseButton::Middle)) => Some(MOUSE_MIDDLE_UP),
                _ => None,
            };
            if let Some(ev_kind) = ev_kind {
                let vk = self.native_mouse_vk(state);
                if super::webview2::send_mouse(
                    &self.session.key,
                    self.dock,
                    ev_kind,
                    vk,
                    0,
                    position,
                    bounds,
                    viewport.scale,
                ) {
                    return;
                }
            }
        }
        #[cfg(target_os = "macos")]
        if super::webkit_macos::is_enabled()
            && (self.dock || !self.session.inspecting() || self.browsing)
            && super::webkit_macos::forward_pointer_or_wheel(
                &self.session.key,
                self.dock,
                kind,
                button,
                self.browsing,
            )
        {
            return;
        }
        let point = surface_point(position, bounds, viewport);
        if kind == "move" {
            let key = (
                point.x.to_bits(),
                point.y.to_bits(),
                button,
                state,
                (viewport.width, viewport.height),
            );
            if self.last_move == Some(key) {
                return;
            }
            self.last_move = Some(key);
        } else {
            self.last_move = None;
        }
        let mut params = json!({
            "kind":kind,"x":point.x,"y":point.y,"modifiers":modifiers(state),"count":click_count,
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
            let scale_x = f32::from(bounds.size.width) / viewport.width as f32;
            let scale_y = f32::from(bounds.size.height) / viewport.height as f32;
            let delta = (wheel.0 / scale_x, wheel.1 / scale_y);
            params["deltaX"] = json!(delta.0);
            params["deltaY"] = json!(delta.1);
        }
        self.session.surface_input(self.dock, "pointer", params);
    }

    /// Holding Cmd (Ctrl on Windows and Linux) in Design mode hands the pointer to the page.
    fn set_browsing(&mut self, held: bool, window: &mut Window, cx: &mut Context<Self>) {
        let held = held
            && !self.dock
            && self.session.inspecting()
            && !self.session.region.load(Relaxed);
        if held == self.browsing || !self.page_buttons.is_empty()
            || self.inspect_press.is_some() || self.pin_press.0.is_some() || self.drag.is_some()
        {
            return;
        }
        if held {
            self.leave_page();
        }
        self.browsing = held;
        // The native layers know pass-through by its old key, Space.
        self.session
            .input("key", json!({"kind": if held { "down" } else { "up" }, "key": "space"}));
        if !held {
            self.last_move = None;
            self.pointer("move", window.mouse_position(), None, Modifiers::default(), 0, (0., 0.));
        }
        cx.notify();
    }

    fn cancel_page_drag(&mut self) {
        if self.page_buttons.is_empty() {
            return;
        }
        // A native context menu may consume the button-up. Release capture
        // outside the document so a later move cannot click the old target.
        let buttons = std::mem::take(&mut self.page_buttons);
        if let Some((bounds, _, viewport)) = self.target.get() {
            for button in buttons {
                self.send_pointer(
                    "up", bounds.origin - point(px(2.), px(2.)), Some(button),
                    Modifiers::default(), 1, (0., 0.), bounds, viewport,
                );
            }
        }
    }

    fn leave_page(&mut self) {
        self.last_move = None;
        if self.page_buttons.is_empty() && std::mem::take(&mut self.in_page) {
            if !self.dock {
                self.session.highlight.lock().unwrap().hover = None;
            }
            #[cfg(target_os = "macos")]
            if super::webkit_macos::is_enabled()
                && (self.dock || !self.session.inspecting() || self.browsing)
                && super::webkit_macos::forward_pointer_or_wheel(
                    &self.session.key, self.dock, "leave", None, false,
                )
            {
                return;
            }
            #[cfg(target_os = "windows")]
            if super::webview2::is_enabled()
                && (self.dock || !self.session.inspecting() || self.browsing)
                && let Some((bounds, _, viewport)) = self.target.get()
            {
                let _ = super::webview2::send_mouse(
                    &self.session.key,
                    self.dock,
                    super::webview2_com::MOUSE_LEAVE,
                    0,
                    0,
                    Point::default(),
                    bounds,
                    viewport.scale,
                );
            }
            self.session.surface_input(
                self.dock,
                "pointer",
                json!({"kind":"leave","x":0,"y":0}),
            );
        }
    }

    fn ruler_down(&mut self, position: Point<Pixels>) -> bool {
        let Some((page, clip, viewport)) = self.target.get() else { return false };
        if self.dock || self.session.region.load(Relaxed) || !clip.contains(&position) {
            return false;
        }
        let emulation = *self.session.emulation_state.lock().unwrap();
        if !emulation.enabled || !emulation.rulers {
            return false;
        }
        let css = ruler_point(position, page, clip, viewport, self.ruler_scale());
        self.session.ruler_guides.lock().unwrap().begin(position, css)
    }

    fn ruler_move(&self, position: Point<Pixels>) -> bool {
        if self.dock {
            return false;
        }
        let Some((page, clip, viewport)) = self.target.get() else { return false };
        let css = ruler_point(position, page, clip, viewport, self.ruler_scale());
        self.session.ruler_guides.lock().unwrap().move_to(position, css)
    }

    fn ruler_scale(&self) -> f32 {
        self.frame.as_ref().map_or(1., |frame| frame.visual_scale)
    }

    fn handle_clipboard(&self, action: ClipboardAction, cx: &mut Context<Self>) -> bool {
        match action {
            ClipboardAction::Paste => {
                if let Some(text) = cx.read_from_clipboard().and_then(|item| item.text())
                    && !text.is_empty()
                {
                    self.session.surface_input(
                        self.dock,
                        "clipboard",
                        json!({"action": "paste", "text": text}),
                    );
                    return true;
                }
                false
            }
            ClipboardAction::SelectAll => {
                self.session.surface_input(
                    self.dock,
                    "clipboard",
                    json!({"action": "selectAll"}),
                );
                true
            }
            ClipboardAction::Copy | ClipboardAction::Cut => {
                let session = self.session.clone();
                let dock = self.dock;
                let mode = if action == ClipboardAction::Cut { "cut" } else { "copy" };
                cx.spawn(async move |_, cx| {
                    if let Some(text) = session.surface_clipboard(dock, mode, None).await {
                        let _ = cx.update(|cx| {
                            cx.write_to_clipboard(ClipboardItem::new_string(text));
                        });
                    }
                })
                .detach();
                true
            }
        }
    }

    fn page_tab(&self, backwards: bool, cx: &mut Context<Self>) {
        if !self.dock && self.session.inspecting() {
            cx.propagate();
            return;
        }
        self.key("down", &Keystroke {
            key: "tab".into(),
            modifiers: Modifiers { shift: backwards, ..Default::default() },
            ..Default::default()
        }, false);
    }

    fn key(&self, kind: &str, stroke: &Keystroke, repeat: bool) -> bool {
        if matches!(
            stroke.key.as_str(),
            "shift" | "control" | "alt" | "cmd" | "super" | "fn"
        ) {
            return false;
        }
        // X11 and Wayland commit text only if keydown propagates. Send ordinary
        // printable keys to the browser once, so canvas tools see keydown/up
        // and can prevent insertion. Keep IME and composed text on the text path.
        let printable = cfg!(target_os = "linux")
            && self.marked.is_empty()
            && stroke.key_char.as_deref().is_some_and(|text| {
                text.len() == 1 && text.is_ascii()
                    && (stroke.key.eq_ignore_ascii_case(text) || stroke.key == "space" && text == " ")
            });
        if stroke.key_char.is_some() && !stroke.modifiers.control && !stroke.modifiers.platform && !printable {
            return false;
        }
        let mut params = json!({"kind":kind,"key":stroke.key,"modifiers":modifiers(stroke.modifiers)});
        if repeat {
            params["repeat"] = json!(true);
        }
        if printable {
            params["text"] = json!(stroke.key_char);
        }
        #[cfg(target_os = "linux")]
        if super::cef_linux::is_enabled() && let Some(code) = gpui_linux::current_xkb_keycode() {
            params["nativeKeyCode"] = json!(code);
        }
        self.session.surface_input(
            self.dock,
            "key",
            params,
        );
        true
    }
}

pub(super) fn modifiers(state: Modifiers) -> Vec<&'static str> {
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

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ClipboardAction {
    Copy,
    Cut,
    Paste,
    SelectAll,
}

fn clipboard_action(stroke: &Keystroke) -> Option<ClipboardAction> {
    let m = stroke.modifiers;
    let primary = if cfg!(target_os = "macos") {
        m.platform && !m.control && !m.alt
    } else {
        m.control && !m.platform && !m.alt
    };
    if primary && !m.shift {
        if stroke.key.eq_ignore_ascii_case("a") {
            return Some(ClipboardAction::SelectAll);
        }
        if stroke.key.eq_ignore_ascii_case("c") {
            return Some(ClipboardAction::Copy);
        }
        if stroke.key.eq_ignore_ascii_case("x") {
            return Some(ClipboardAction::Cut);
        }
        if stroke.key.eq_ignore_ascii_case("v") {
            return Some(ClipboardAction::Paste);
        }
    }
    if primary && m.shift && stroke.key.eq_ignore_ascii_case("v") {
        return Some(ClipboardAction::Paste);
    }
    #[cfg(not(target_os = "macos"))]
    {
        if m.shift && !m.control && !m.alt && !m.platform && stroke.key.eq_ignore_ascii_case("insert") {
            return Some(ClipboardAction::Paste);
        }
        if m.control && !m.shift && !m.alt && !m.platform && stroke.key.eq_ignore_ascii_case("insert") {
            return Some(ClipboardAction::Copy);
        }
        if m.shift && !m.control && !m.alt && !m.platform && stroke.key.eq_ignore_ascii_case("delete") {
            return Some(ClipboardAction::Cut);
        }
    }
    None
}

fn page_shortcut(stroke: &Keystroke) -> Option<&'static str> {
    let m = stroke.modifiers;
    if !m.secondary() || m.alt || (m.control && m.platform) {
        return None;
    }
    match (stroke.key.to_ascii_lowercase().as_str(), m.shift) {
        ("f", false) => Some("find"),
        ("r", true) => Some("hard-reload"),
        ("=" | "+", _) => Some("zoom-in"),
        ("-", false) => Some("zoom-out"),
        ("0", false) => Some("zoom-reset"),
        _ => None,
    }
}

fn devtools_shortcut(stroke: &Keystroke) -> bool {
    let modifiers = stroke.modifiers;
    if cfg!(target_os = "macos")
        && modifiers.platform
        && modifiers.alt
        && !modifiers.shift
        && !modifiers.control
        && stroke.key.eq_ignore_ascii_case("i")
    {
        return true;
    }
    !modifiers.alt
        && if modifiers.control || modifiers.platform {
            modifiers.shift && stroke.key.eq_ignore_ascii_case("i")
        } else {
            !modifiers.shift && stroke.key.eq_ignore_ascii_case("f12")
        }
}

impl Drop for Surface {
    fn drop(&mut self) {
        #[cfg(target_os = "windows")]
        if self.had_native_focus {
            self.had_native_focus = false;
            super::webview2::return_focus_to_host(self.native_hwnd);
        }
        #[cfg(target_os = "macos")]
        if self.had_native_focus {
            self.had_native_focus = false;
            super::webkit_macos::return_focus_to_host(self.native_host_view);
        }
    }
}

impl Render for Surface {
    fn render(&mut self, window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        super::note_display_scale(window.scale_factor());
        // Drop images retired on the PREVIOUS paint now that a newer scene has been drawn;
        // move this frame's replaced images to deferred_drop so they stay valid until next paint.
        for image in self.deferred_drop.drain(..) {
            let _ = window.drop_image(image);
        }
        self.deferred_drop.append(&mut self.pending_drop);
        let session = self.session.clone();
        let paint_session = session.clone();
        let dock = self.dock;
        let emulation = if dock {
            super::EmulationState::default()
        } else {
            *self.session.emulation_state.lock().unwrap()
        };
        let device_size = emulation.size;
        if self.device_size != device_size {
            self.device_size = device_size;
            self.drag = None;
            self.inspect_press = None;
            self.pin_press = PinPress::default();
        }
        let device_zoom = emulation.scale;
        let rulers = emulation.rulers;
        let frame = self.frame.as_ref().filter(|frame| match device_size {
            Some(size) => frame.emulated && frame.css_size == size,
            None => !frame.emulated,
        }).cloned();
        let css_size = frame.as_ref().map(|frame| frame.css_size);
        let target = self.target.clone();
        let focus = self.focus.clone();
        let focused = focus.is_focused(window);
        let entity = cx.entity();
        let selecting_region = !dock && self.session.region.load(Relaxed);
        let inspecting = !dock && self.session.inspecting();
        #[cfg(target_os = "linux")]
        if inspecting || selecting_region {
            self.page_keys.update(&session, dock, Modifiers::default());
        }
        let browsing = self.browsing;
        #[cfg(target_os = "windows")]
        let native_mode = super::webview2::is_enabled();
        #[cfg(target_os = "macos")]
        let native_mode = super::webkit_macos::is_enabled();
        #[cfg(target_os = "linux")]
        let native_mode = {
            self.ensure_blur_hook(window, cx);
            super::cef_linux::is_enabled()
        };
        #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
        let native_mode = false;
        #[cfg(target_os = "macos")]
        let native_host_view = {
            self.ensure_blur_hook(window, cx);
            // Design mode keeps the page focused (its keys still come here), so a menu
            // open on the page doesn't close on blur.
            let native_focused = native_mode
                && focused
                && self.session.shown.load(Relaxed)
                && !selecting_region
                && window.is_window_active();
            if self.had_native_focus && !native_focused {
                super::webkit_macos::return_focus_to_host(self.native_host_view);
                self.had_native_focus = false;
            } else if !self.had_native_focus && native_focused {
                self.had_native_focus =
                    super::webkit_macos::focus_surface(&self.session.key, self.dock);
            }
            self.native_host_view
        };
        #[cfg(target_os = "windows")]
        let native_hwnd = {
            self.ensure_blur_hook(window, cx);
            let native_focused = native_mode
                && focused
                && self.session.shown.load(Relaxed)
                && !inspecting
                && !selecting_region
                && !self.browsing
                && window.is_window_active();
            if self.had_native_focus && !native_focused {
                super::webview2::return_focus_to_host(self.native_hwnd);
            } else if !self.had_native_focus && native_focused {
                super::webview2::focus_surface(&self.session.key, self.dock);
            }
            self.had_native_focus = native_focused;
            self.native_hwnd
        };
        #[cfg(target_os = "windows")]
        let native_focused = self.had_native_focus;
        let ink = self.ink();
        let labels = self.labels.clone();
        if inspecting && !self.was_inspecting && !selecting_region {
            self.last_move = None;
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
        if self.browsing && (!inspecting || !window.is_window_active() && self.page_buttons.is_empty()) {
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

        let key = if dock {
            format!("{}{DEVTOOLS_SUFFIX}", self.session.key)
        } else {
            self.session.key.clone()
        };
        let mut view = div()
            .id(SharedString::from(key))
            .size_full()
            .overflow_hidden()
            .bg(ink.stage)
            .track_focus(&self.focus)
            .key_context("Browser")
            .on_any_mouse_down(cx.listener(|this, ev: &MouseDownEvent, window, cx| {
                this.set_browsing(pass_through_held(ev.modifiers), window, cx);
                if !this.dock
                    && (!this.session.inspecting() || this.browsing)
                    && !this.session.region.load(Relaxed)
                {
                    match ev.button {
                        MouseButton::Navigate(NavigationDirection::Back) => {
                            this.session.event("shortcut", json!({"key": "back"}));
                            cx.stop_propagation();
                            return;
                        }
                        MouseButton::Navigate(NavigationDirection::Forward) => {
                            this.session.event("shortcut", json!({"key": "forward"}));
                            cx.stop_propagation();
                            return;
                        }
                        _ => {}
                    }
                }
                if ev.button == MouseButton::Left {
                    let pin = this.pin_at(ev.position);
                    if this.pin_press.begin(pin) {
                        this.leave_page();
                        cx.stop_propagation();
                        return;
                    }
                }
                if this.dock || !this.session.highlight.lock().unwrap().has_selection() || this.browsing {
                    this.focus(window, cx);
                }
                this.session.touched();
                if ev.button == MouseButton::Left && this.ruler_down(ev.position) {
                    cx.stop_propagation();
                    return;
                }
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
            .on_mouse_move(cx.listener(|this, ev: &MouseMoveEvent, window, cx| {
                // A drag keeps the mode it started in.
                if ev.pressed_button.is_none() {
                    this.set_browsing(pass_through_held(ev.modifiers), window, cx);
                }
                if ev.pressed_button == Some(MouseButton::Left) && this.ruler_move(ev.position) {
                    this.leave_page();
                    cx.notify();
                    cx.stop_propagation();
                    return;
                }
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
            .hover_listener_mode(HoverListenerMode::InputModalityIndependent)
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
                if !this.dock && (this.session.region.load(Relaxed) || this.drag.is_some()) {
                    cx.stop_propagation();
                    return;
                }
                if !this.target.get().is_some_and(|(_, clip, _)| clip.contains(&ev.position)) {
                    return;
                }
                #[cfg(target_os = "windows")]
                if this.send_native_wheel(ev.position, page_modifiers(ev.modifiers, this.browsing), ev.delta) {
                    cx.stop_propagation();
                    return;
                }
                #[cfg(target_os = "macos")]
                if super::webkit_macos::is_enabled()
                    && super::webkit_macos::forward_pointer_or_wheel(
                        &this.session.key,
                        this.dock,
                        "wheel",
                        None,
                        false,
                    )
                {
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
            .on_pinch(cx.listener(|this, ev: &PinchEvent, _, cx| {
                if !this.target.get().is_some_and(|(_, clip, _)| clip.contains(&ev.position)) {
                    return;
                }
                if !this.dock && (this.session.region.load(Relaxed) || this.drag.is_some()) {
                    cx.stop_propagation();
                    return;
                }
                #[cfg(target_os = "macos")]
                if super::webkit_macos::is_enabled()
                    && (this.dock || !this.session.inspecting() || this.browsing)
                    && super::webkit_macos::forward_pointer_or_wheel(
                        &this.session.key,
                        this.dock,
                        "magnify",
                        None,
                        false,
                    )
                {
                    cx.stop_propagation();
                    return;
                }
                if this.dock || !this.session.inspecting() || this.browsing {
                    let mut mods = page_modifiers(ev.modifiers, this.browsing);
                    mods.control = true;
                    let dy = -ev.delta * 100.;
                    if dy.is_finite() && dy.abs() > f32::EPSILON
                        && let Some((bounds, _, viewport)) = this.target.get()
                    {
                        this.send_pointer("wheel", ev.position, None, mods, 0, (0., dy), bounds, viewport);
                    }
                }
                cx.stop_propagation();
            }))
            .on_modifiers_changed(cx.listener(|this, ev: &ModifiersChangedEvent, window, cx| {
                #[cfg(target_os = "linux")]
                if this.dock || !this.session.inspecting() && !this.session.region.load(Relaxed) {
                    this.page_keys.update(&this.session, this.dock, ev.modifiers);
                }
                this.set_browsing(pass_through_held(ev.modifiers), window, cx);
            }))
            // The shell resolves these actions before on_key_down. Keep focus
            // traversal inside a focused web page, including HTML forms.
            .on_action(cx.listener(|this, _: &gpui_shell::root::Tab, _, cx| this.page_tab(false, cx)))
            .on_action(cx.listener(|this, _: &gpui_shell::root::TabPrev, _, cx| this.page_tab(true, cx)))
            // A focused page zooms itself with the keys bound to app zoom, as in a browser.
            .on_action(cx.listener(|this, action: &gpui_shell::action::ShellAction, _, cx| {
                let key = match action.id() {
                    "app.zoom_in" => "zoom-in",
                    "app.zoom_out" => "zoom-out",
                    "app.zoom_reset" => "zoom-reset",
                    _ => return cx.propagate(),
                };
                if this.dock {
                    return cx.propagate();
                }
                this.session.event("shortcut", json!({ "key": key }));
            }))
            .on_key_down(cx.listener(|this, ev: &KeyDownEvent, _, cx| {
                let stroke = &ev.keystroke;
                if devtools_shortcut(stroke) {
                    if !ev.is_held {
                        this.session.event("shortcut", json!({"key":"devtools"}));
                    }
                    cx.stop_propagation();
                } else if this.dock {
                    if let Some(action) = clipboard_action(stroke) {
                        if this.handle_clipboard(action, cx) || this.key("down", stroke, ev.is_held) {
                            cx.stop_propagation();
                        }
                    } else if this.key("down", stroke, ev.is_held) {
                        cx.stop_propagation();
                    }
                } else if stroke.key == "escape" {
                    if !this.session.inspecting() && !this.session.region.load(Relaxed) && this.drag.is_none() {
                        // Dismiss page popovers before the existing chrome focus fallback.
                        this.key("down", stroke, ev.is_held);
                    }
                    let implicit_drag = this.drag.is_some() && !this.session.region.load(Relaxed);
                    this.session.region.store(false, Relaxed);
                    this.drag = None;
                    this.inspect_press = None;
                    if !implicit_drag && !ev.is_held {
                        this.session.event("escape", json!({}));
                    }
                    cx.notify();
                    cx.stop_propagation();
                } else if (stroke.modifiers.platform || stroke.modifiers.control)
                    && !stroke.modifiers.alt
                    && stroke.modifiers.shift
                    && stroke.key.eq_ignore_ascii_case("d")
                {
                    if !ev.is_held {
                        this.session.event("shortcut", json!({"key":"design"}));
                    }
                    cx.stop_propagation();
                } else if (stroke.modifiers.platform || stroke.modifiers.control)
                    && !stroke.modifiers.alt
                    && !stroke.modifiers.shift
                    && matches!(stroke.key.as_str(), "l" | "r" | "t" | "w" | "[" | "]")
                {
                    let key = match stroke.key.as_str() {
                        "[" => "back",
                        "]" => "forward",
                        other => other,
                    };
                    if !ev.is_held {
                        this.session.event("shortcut", json!({"key": key}));
                    }
                    cx.stop_propagation();
                } else if let Some(key) = page_shortcut(stroke) {
                    if !ev.is_held || key.starts_with("zoom") {
                        this.session.event("shortcut", json!({ "key": key }));
                    }
                    cx.stop_propagation();
                } else if this.session.inspecting() {
                    // Space would reach the native layers as pass-through, which only Cmd/Ctrl starts.
                    if !this.session.region.load(Relaxed)
                        && !matches!(stroke.key.as_str(), "space" | " ")
                    {
                        this.session
                            .input("key", json!({"kind":"down","key":stroke.key,"modifiers":modifiers(stroke.modifiers)}));
                    }
                    cx.stop_propagation();
                } else if let Some(action) = clipboard_action(stroke) {
                    if this.handle_clipboard(action, cx) || this.key("down", stroke, ev.is_held) {
                        cx.stop_propagation();
                    }
                } else if this.key("down", stroke, ev.is_held) {
                    cx.stop_propagation();
                }
            }))
            .on_key_up(cx.listener(|this, ev: &KeyUpEvent, _, cx| {
                let stroke = &ev.keystroke;
                if devtools_shortcut(stroke) {
                    cx.stop_propagation();
                    return;
                }
                if this.dock {
                    if clipboard_action(stroke).is_some() || this.key("up", stroke, false) {
                        cx.stop_propagation();
                    }
                    return;
                }
                if this.session.inspecting() && matches!(stroke.key.as_str(), "space" | " ") {
                    cx.stop_propagation();
                    return;
                }
                if stroke.key == "escape" && this.session.inspecting()
                    || (stroke.modifiers.platform || stroke.modifiers.control)
                        && !stroke.modifiers.alt
                        && stroke.modifiers.shift
                        && stroke.key.eq_ignore_ascii_case("d")
                    || (stroke.modifiers.platform || stroke.modifiers.control)
                        && !stroke.modifiers.alt
                        && !stroke.modifiers.shift
                        && matches!(stroke.key.as_str(), "l" | "r" | "t" | "w" | "[" | "]")
                    || page_shortcut(stroke).is_some()
                    || clipboard_action(stroke).is_some()
                    || this.key("up", stroke, false)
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
        } else if native_mode {
            #[cfg(any(target_os = "windows", target_os = "linux"))]
            {
                let code = self.session.native_cursor.load(Relaxed);
                view.style().mouse_cursor = Some(super::native_common::cursor_style_from_code(code));
            }
        }
        for button in [MouseButton::Left, MouseButton::Middle, MouseButton::Right] {
            view = view.on_mouse_up_out(
                button,
                cx.listener(|this, ev: &MouseUpEvent, window, cx| {
                    if ev.button == MouseButton::Left {
                        this.ruler_move(ev.position);
                        if !this.dock && this.session.ruler_guides.lock().unwrap().end().is_some() {
                            cx.notify();
                            return;
                        }
                        let _ = this.pin_press.end(None);
                        if this.drag.is_some() {
                            this.region_pointer("up", ev.position, true, cx);
                            return;
                        }
                        this.inspect_press = None;
                    }
                    if this.page_buttons.contains(&ev.button) {
                        this.pointer("up", ev.position, Some(ev.button), ev.modifiers, ev.click_count, (0., 0.));
                        this.leave_page();
                        this.set_browsing(pass_through_held(ev.modifiers), window, cx);
                    }
                }),
            );
            view = view.on_mouse_up(
                button,
                cx.listener(|this, ev: &MouseUpEvent, window, cx| {
                    if ev.button == MouseButton::Left {
                        this.ruler_move(ev.position);
                        let guide = if this.dock { None } else { this.session.ruler_guides.lock().unwrap().end() };
                        match guide {
                            Some(true) => {
                                cx.notify();
                                cx.stop_propagation();
                                return;
                            }
                            Some(false) => {
                                // A click in the ruler strip still reaches the page.
                                if !this.region_pointer("down", ev.position, true, cx) {
                                    this.pointer("down", ev.position, Some(ev.button), ev.modifiers, ev.click_count, (0., 0.));
                                }
                            }
                            None => {}
                        }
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
                    this.set_browsing(pass_through_held(ev.modifiers), window, cx);
                }),
            );
        }
        view.child(
            canvas(
                move |bounds, window, _| {
                    let scale = window.scale_factor().clamp(0.5, 4.);
                    let (width, height) = if native_mode {
                        (
                            f32::from(bounds.size.width).round().max(1.) as u32,
                            f32::from(bounds.size.height).round().max(1.) as u32,
                        )
                    } else {
                        // Match the helper's bounded CSS viewport, independent of raster scale.
                        (
                            f32::from(bounds.size.width)
                                .round()
                                .clamp(1., MAX_CSS_WIDTH as f32) as u32,
                            f32::from(bounds.size.height)
                                .round()
                                .clamp(1., MAX_CSS_HEIGHT as f32) as u32,
                        )
                    };
                    let viewport = Viewport {
                        width,
                        height,
                        scale,
                    };
                    // Input and overlays follow the CSS viewport of the frame
                    // still on screen, not the bitmap or pending resize size.
                    let shown_viewport = if native_mode {
                        device_size.map_or(viewport, |(width, height)| Viewport { width, height, scale })
                    } else {
                        css_size.or(device_size).map_or(
                            viewport,
                            |(width, height)| Viewport { width, height, scale },
                        )
                    };
                    let (fit, clip) = if device_size.is_some() {
                        let (fit, zoom) = emulated_frame(bounds, shown_viewport, device_zoom);
                        let clip = fit.intersect(&frame_inset(bounds));
                        if !bounds.is_empty() {
                            session.report_emulation_layout(
                                Viewport { scale: zoom, ..shown_viewport },
                                Rect {
                                    x: (clip.origin.x - bounds.origin.x).into(),
                                    y: (clip.origin.y - bounds.origin.y).into(),
                                    width: clip.size.width.into(),
                                    height: clip.size.height.into(),
                                },
                            );
                        }
                        (fit, clip)
                    } else if native_mode {
                        (bounds, bounds)
                    } else {
                        let fit = css_size.map_or(bounds, |(width, height)| {
                            contained(bounds, width as f32, height as f32)
                        });
                        (fit, fit)
                    };
                    let interactive = !clip.is_empty()
                        && (native_mode || ((!dock && device_size.is_none()) || css_size.is_some()));
                    target.set(interactive.then_some((fit, clip, shown_viewport)));
                    if !bounds.is_empty() {
                        if dock {
                            session.resize_dock(viewport);
                        } else {
                            session.resize(viewport);
                        }
                    }
                    (fit, clip, shown_viewport)
                },
                move |_, (fit, clip, viewport), window, cx| {
                    if clip.is_empty() {
                        return;
                    }
                    // Div's normal move listener stops at its hitbox. Keep
                    // browser drags alive across the panel and window edges.
                    let drag_owner = entity.clone();
                    window.on_mouse_event(move |ev: &MouseMoveEvent, phase, _, cx| {
                        if phase.capture() && !drag_owner.read(cx).page_buttons.is_empty() {
                            drag_owner.update(cx, |this, cx| {
                                if let Some(button) = ev.pressed_button {
                                    if !this.page_buttons.contains(&button) {
                                        return;
                                    }
                                    this.pointer("move", ev.position, Some(button), ev.modifiers, 0, (0., 0.));
                                    cx.stop_propagation();
                                } else {
                                    this.cancel_page_drag();
                                }
                            });
                        }
                    });
                    if device_size.is_some() {
                        // The emulated device sits in a 1 px frame on the stage.
                        let ring = Bounds::new(
                            fit.origin - point(px(1.), px(1.)),
                            size(fit.size.width + px(2.), fit.size.height + px(2.)),
                        );
                        window.paint_quad(quad(ring, px(0.), rgba(0), px(1.), ink.frame, BorderStyle::Solid));
                    }
                    window.with_content_mask(Some(ContentMask { bounds: clip }), |window| {
                        #[allow(unused_mut)]
                        let mut has_surface_content = frame.is_some();
                        #[cfg(target_os = "windows")]
                        if native_mode {
                            super::webview2::sync_surface_layout(
                                &paint_session.key,
                                dock,
                                native_hwnd,
                                fit,
                                clip,
                                viewport,
                                window.scale_factor(),
                                window.bounds().origin,
                                native_focused,
                            );
                            if super::webview2::surface_ready(&paint_session.key, dock) {
                                window.paint_native_surface(clip);
                                has_surface_content = true;
                                if rulers {
                                    let guides = paint_session.ruler_guides.lock().unwrap();
                                    paint_rulers(fit, clip, viewport, 1., &guides, ink.region, &mut labels.borrow_mut(), window, cx);
                                }
                            }
                        }
                        #[cfg(target_os = "macos")]
                        if native_mode {
                            super::webkit_macos::sync_surface_layout(
                                &paint_session.key,
                                dock,
                                native_host_view,
                                fit,
                                clip,
                                viewport,
                                window.scale_factor(),
                            );
                            if super::webkit_macos::surface_ready(&paint_session.key, dock) {
                                window.paint_native_surface(clip);
                                has_surface_content = true;
                                if rulers {
                                    let guides = paint_session.ruler_guides.lock().unwrap();
                                    paint_rulers(fit, clip, viewport, 1., &guides, ink.region, &mut labels.borrow_mut(), window, cx);
                                }
                            }
                        }
                        #[cfg(target_os = "linux")]
                        if native_mode {
                            super::cef_linux::sync_surface_layout(
                                &paint_session.key,
                                dock,
                                viewport,
                                window.scale_factor(),
                            );
                            if let Some(surface_id) = super::cef_linux::surface_id(&paint_session.key, dock) {
                                window.paint_native_surface_texture(surface_id, fit);
                                has_surface_content = true;
                                if rulers {
                                    let guides = paint_session.ruler_guides.lock().unwrap();
                                    paint_rulers(fit, clip, viewport, 1., &guides, ink.region, &mut labels.borrow_mut(), window, cx);
                                }
                            }
                        }
                        if !native_mode
                            && let Some(frame) = &frame
                        {
                            let _ = window.paint_image(
                                clip,
                                crisp(fit, frame.image.size(0), window.scale_factor()),
                                Corners::default(),
                                frame.image.clone(),
                                0,
                                false,
                            );
                            if rulers {
                                let guides = paint_session.ruler_guides.lock().unwrap();
                                paint_rulers(fit, clip, viewport, frame.visual_scale, &guides, ink.region, &mut labels.borrow_mut(), window, cx);
                            }
                        }
                        if let Some(rect) = region {
                            let highlight = project(rect, fit, viewport).intersect(&fit);
                            if !highlight.is_empty() {
                                window.paint_quad(quad(
                                    highlight,
                                    px(0.),
                                    ink.region.opacity(0.16),
                                    px(1.5),
                                    ink.region,
                                    BorderStyle::Solid,
                                ));
                            }
                        } else if inspecting && !selecting_region && has_surface_content {
                            let highlight = paint_session.highlight.lock().unwrap();
                            for target in highlight
                                .selected
                                .iter()
                                .filter(|target| matches_viewport(target.viewport, viewport))
                            {
                                paint_highlight(target, true, fit, viewport, ink, window);
                            }
                            if let Some(hover) = highlight
                                .hover
                                .as_ref()
                                .filter(|target| !browsing && matches_viewport(target.viewport, viewport))
                            {
                                // A hover over a selected element contributes only its label.
                                let already_outlined = highlight
                                    .selected
                                    .iter()
                                    .any(|target| target.same_element(hover));
                                if !already_outlined {
                                    paint_highlight(hover, false, fit, viewport, ink, window);
                                }
                                paint_hover_label(hover, fit, viewport, ink, &mut labels.borrow_mut(), window, cx);
                            }
                            let badges = highlight.badges(fit, viewport);
                            if !badges.is_empty() {
                                let mut cache = labels.borrow_mut();
                                for (_, number, badge) in badges {
                                    paint_pin(number, badge, ink, &mut cache, window, cx);
                                }
                            }
                        }
                        if focused && !inspecting && !selecting_region {
                            window.handle_input(
                                &focus,
                                ElementInputHandler::new(clip, entity.clone()),
                                cx,
                            );
                        }
                    });
                },
            )
            .size_full(),
        )
    }
}

/// Where to draw a page frame inside `fit`. A frame made for this display is drawn at its own
/// pixel size on whole device pixels: `fit` follows the panel, so it's often a fraction of a
/// pixel off the frame (a 1.5x display halves pixels), and resampling by even that much reads as
/// blurry text. Frames of another density (the quick CSS-resolution preview, a frame from before
/// a resize, a zoomed device) are stretched over `fit`, as before.
fn crisp(fit: Bounds<Pixels>, image: Size<DevicePixels>, scale: f32) -> Bounds<Pixels> {
    let natural = size(px(image.width.0 as f32 / scale), px(image.height.0 as f32 / scale));
    let near = |a: Pixels, b: Pixels| (f32::from(a) - f32::from(b)).abs() <= 1.;
    if scale <= 0. || !near(natural.width, fit.size.width) || !near(natural.height, fit.size.height) {
        return fit;
    }
    let snap = |at: Pixels| px((f32::from(at) * scale).round() / scale);
    Bounds::new(point(snap(fit.origin.x), snap(fit.origin.y)), natural)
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

fn frame_inset(bounds: Bounds<Pixels>) -> Bounds<Pixels> {
    Bounds::new(
        bounds.origin + point(px(10.), px(10.)),
        size(
            (bounds.size.width - px(20.)).max(px(0.)),
            (bounds.size.height - px(20.)).max(px(0.)),
        ),
    )
}

fn emulated_frame(
    bounds: Bounds<Pixels>,
    viewport: Viewport,
    manual: Option<f32>,
) -> (Bounds<Pixels>, f32) {
    let width = viewport.width as f32;
    let height = viewport.height as f32;
    let zoom = manual.unwrap_or_else(|| {
        let fit = ((f32::from(bounds.size.width) - 24.) / width)
            .min((f32::from(bounds.size.height) - 24.) / height)
            .min(10. / viewport.scale);
        (((fit * 100.) + 1e-5).floor() / 100.).max(0.10)
    });
    let available = frame_inset(bounds);
    let size = size(px(width * zoom), px(height * zoom));
    let offset = point(
        (available.size.width - size.width).max(px(0.)) / 2.,
        (available.size.height - size.height).max(px(0.)) / 2.,
    );
    (Bounds::new(available.origin + offset, size), zoom)
}

fn surface_point(position: Point<Pixels>, page: Bounds<Pixels>, viewport: Viewport) -> Point<f32> {
    point(
        (position.x - page.origin.x) / page.size.width * viewport.width as f32,
        (position.y - page.origin.y) / page.size.height * viewport.height as f32,
    )
}

// A tick every 10 CSS px; every 100th is labelled.
fn ruler_ticks(limit: u32, length: Pixels) -> impl Iterator<Item = (u32, Pixels, bool)> {
    (10..limit).step_by(10).map(move |css| (css, length * (css as f32 / limit as f32), css % 100 == 0))
}

fn ruler_point(
    position: Point<Pixels>,
    page: Bounds<Pixels>,
    clip: Bounds<Pixels>,
    viewport: Viewport,
    visual_scale: f32,
) -> Point<f32> {
    let clamped = point(
        position.x.clamp(clip.origin.x, clip.origin.x + clip.size.width),
        position.y.clamp(clip.origin.y, clip.origin.y + clip.size.height),
    );
    let css = surface_point(clamped, page, viewport);
    point(css.x / visual_scale, css.y / visual_scale)
}

fn paint_filled(bounds: Bounds<Pixels>, color: Rgba, window: &mut Window) {
    window.paint_quad(quad(bounds, px(0.), color, px(0.), color, BorderStyle::Solid));
}

fn left_ruler_label(css: u32, tick: Pixels, zoom: f32) -> (Bounds<Pixels>, String) {
    use std::fmt::Write as _;

    // GPUI can cache an SVG alpha mask, but its shaped text has no rotation.
    // These tabular numeral strokes use a 5 × 7 cell and need no font lookup.
    const DIGITS: [&str; 10] = [
        "M2.5 .8C1.3 .8 .8 1.9 .8 3.5S1.3 6.2 2.5 6.2 4.2 5.1 4.2 3.5 3.7 .8 2.5 .8Z",
        "M1.5 2 2.7 .8V6.2M1.4 6.2H4",
        "M.8 2C.8 .3 4.2 .3 4.2 2.1C4.2 3.6 .8 4.5 .8 6.2H4.2",
        "M.9 1.4C1.6 .4 4.1 .4 4.1 2C4.1 2.8 3.4 3.4 2.4 3.4C3.5 3.4 4.2 4 4.2 4.9C4.2 6.5 1.7 6.6 .8 5.6",
        "M3.5 6.2V.8L.8 4.5H4.3",
        "M4 .8H1.2L.9 3.5C2 2.6 4.2 3 4.2 4.7C4.2 6.4 2 6.7 .8 5.7",
        "M3.9 1.3C2.5 .1 .8 1.1 .8 3.8C.8 5.4 1.4 6.2 2.6 6.2C4.7 6.2 4.8 3.1 2.7 3.1C1.8 3.1 1.2 3.5 .8 4.2",
        "M.8 .8H4.2L1.7 6.2",
        "M2.5 3.3C.4 3.3 .4 .8 2.5 .8S4.6 3.3 2.5 3.3C.1 3.3 .1 6.2 2.5 6.2S4.9 3.3 2.5 3.3Z",
        "M1.1 5.7C2.5 6.9 4.2 5.9 4.2 3.2C4.2 1.6 3.6 .8 2.4 .8C.3 .8 .2 3.9 2.3 3.9C3.2 3.9 3.8 3.5 4.2 2.8",
    ];
    let number = css.to_string();
    let height = number.len() * 5;
    let mut svg = format!(
        r#"<svg xmlns="http://www.w3.org/2000/svg" width="7" height="{height}"><g transform="translate(0 {height}) rotate(-90)" fill="none" stroke="black" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round">"#,
    );
    for (index, digit) in number.bytes().enumerate() {
        let path = DIGITS[usize::from(digit - b'0')];
        let _ = write!(svg, r#"<path d="{path}" transform="translate({} 0)"/>"#, index * 5);
    }
    svg.push_str("</g></svg>");

    // Inset from the page edge and leave the 100 px tick unobstructed.
    let extent = px(height as f32 * zoom);
    let bounds = Bounds::new(
        point(px(4. * zoom), tick - px(2. * zoom) - extent),
        size(px(7. * zoom), extent),
    );
    (bounds, svg)
}

// The rulers are paper laid on the page itself, so they keep the board's light paper and grey ink
// under every app theme.
const RULER_PAPER: u32 = 0xffffffe6;
const RULER_TICK: u32 = 0x9ca3afff;
const RULER_LABEL: u32 = 0x4b5563ff;

#[allow(clippy::too_many_arguments)]
fn paint_rulers(
    page: Bounds<Pixels>,
    clip: Bounds<Pixels>,
    viewport: Viewport,
    visual_scale: f32,
    guides: &RulerGuides,
    guide_color: Hsla,
    cache: &mut LabelCache,
    window: &mut Window,
    cx: &mut App,
) {
    let zoom = f32::from(page.size.width) / viewport.width as f32 * visual_scale;
    let band = px(12. * zoom);
    let origin = page.origin;
    let ink = rgba(RULER_TICK);
    let text = rgba(RULER_LABEL);
    let paper = rgba(RULER_PAPER);
    paint_filled(Bounds::new(origin, size(clip.size.width, band)), paper, window);
    let left_strip = Bounds::new(
        origin + point(px(0.), band),
        size(band, (clip.size.height - band).max(px(0.))),
    );
    paint_filled(left_strip, paper, window);
    for (horizontal, visible, guide) in [
        (true, clip.size.width, guides.vertical),
        (false, clip.size.height, guides.horizontal),
    ] {
        let limit = (f32::from(visible) / zoom).ceil() as u32;
        for (css, at, major) in ruler_ticks(limit, px(limit as f32 * zoom)) {
            let tick = px((if major { 10. } else { 5. }) * zoom);
            let stroke = px(zoom.clamp(0.5, 1.));
            let (offset, tick_size) = if horizontal { (point(at, px(0.)), size(stroke, tick)) }
                else { (point(px(0.), at), size(tick, stroke)) };
            paint_filled(Bounds::new(origin + offset, tick_size), ink, window);
            if major && horizontal {
                let font_size = px((8. * zoom).max(3.));
                let label = cache.ruler_tick(css, font_size, text.into(), window);
                let inset = point(at + px(2. * zoom), px(2. * zoom));
                let _ = label.paint(origin + inset, font_size, TextAlign::Left, None, window, cx);
            } else if major {
                let (label, svg) = left_ruler_label(css, at, zoom);
                let bounds = Bounds::new(origin + label.origin, label.size);
                window.with_content_mask(Some(ContentMask { bounds: left_strip }), |window| {
                    let _ = window.paint_svg(
                        bounds,
                        format!("browser/left-ruler/{css}").into(),
                        Some(svg.as_bytes()),
                        TransformationMatrix::unit(),
                        text.into(),
                        cx,
                    );
                });
            }
        }
        if let Some(css) = guide {
            let at = px(css * zoom);
            if at >= visible {
                continue;
            }
            let (offset, length) = if horizontal {
                (point(at, band), size(px(1.), clip.size.height))
            } else {
                (point(band, at), size(clip.size.width, px(1.)))
            };
            paint_filled(Bounds::new(origin + offset, length), guide_color.into(), window);
            let font_size = px((9. * zoom).clamp(7., 14.));
            let label = colored_label_line(format!("{css:.0} px"), font_size, guide_color, window);
            let _ = label.paint(origin + offset + point(px(2.), px(2.)), font_size, TextAlign::Left, None, window, cx);
        }
    }
}

fn project(rect: Rect, bounds: Bounds<Pixels>, viewport: Viewport) -> Bounds<Pixels> {
    let scale_x = bounds.size.width / viewport.width as f32;
    let scale_y = bounds.size.height / viewport.height as f32;
    Bounds::new(
        bounds.origin + point(scale_x * rect.x, scale_y * rect.y),
        size(scale_x * rect.width, scale_y * rect.height),
    )
}

const LABEL_HEIGHT: f32 = 19.;

// The element's name sits above its right edge, or below it near the top of the page.
fn label_bounds(
    target: Bounds<Pixels>,
    page: Bounds<Pixels>,
    text_width: Pixels,
) -> Bounds<Pixels> {
    let height = px(LABEL_HEIGHT);
    let width = (text_width + px(16.)).min(page.size.width);
    let x = (target.right() - width).min(page.right() - width).max(page.left());
    let above = target.top() - height - px(4.);
    let y = if above >= page.top() {
        above
    } else {
        target.bottom() + px(4.)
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
    ink: Ink,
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
        ink.fill,
        px(if selected { 2. } else { 1. }),
        if selected { ink.selected } else { ink.hover },
        BorderStyle::Solid,
    ));
}

fn label_line(text: String, font_size: Pixels, color: Hsla, window: &Window) -> ShapedLine {
    weighted_label_line(text, font_size, color, FontWeight::MEDIUM, window)
}

fn colored_label_line(text: String, font_size: Pixels, color: Hsla, window: &Window) -> ShapedLine {
    weighted_label_line(text, font_size, color, FontWeight::NORMAL, window)
}

fn weighted_label_line(text: String, font_size: Pixels, color: Hsla, weight: FontWeight, window: &Window) -> ShapedLine {
    let run = TextRun {
        len: text.len(),
        font: Font { weight, ..font("JetBrains Mono") },
        color,
        background_color: None,
        underline: None,
        strikethrough: None,
    };
    window
        .text_system()
        .shape_line(text.into(), font_size, &[run], None)
}

fn page_modifiers(mut state: Modifiers, passing: bool) -> Modifiers {
    if passing {
        if cfg!(target_os = "macos") {
            state.platform = false;
        } else {
            state.control = false;
        }
    }
    state
}

fn pass_through_held(modifiers: Modifiers) -> bool {
    if cfg!(target_os = "macos") {
        modifiers.platform
    } else {
        modifiers.control
    }
}

fn paint_hover_label(
    target: &Target,
    page: Bounds<Pixels>,
    viewport: Viewport,
    ink: Ink,
    cache: &mut LabelCache,
    window: &mut Window,
    cx: &mut App,
) {
    let visible = project(target.rect, page, viewport).intersect(&page);
    if visible.is_empty()
        || target.label.is_empty()
        || page.size.height < px(LABEL_HEIGHT)
        || page.size.width < px(24.)
    {
        return;
    }
    let line = cache.hover_line(&target.label, ink.label_text, window);
    let badge = label_bounds(visible, page, line.width);
    window.paint_quad(quad(
        badge,
        px(6.),
        ink.label,
        px(0.),
        ink.label,
        BorderStyle::Solid,
    ));
    let inset = Bounds::new(
        badge.origin + point(px(8.), px(0.)),
        size(badge.size.width - px(16.), badge.size.height),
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

// Queued notes' numbers: the label's colours in a ringed circle.
fn paint_pin(
    number: u64,
    bounds: Bounds<Pixels>,
    ink: Ink,
    cache: &mut LabelCache,
    window: &mut Window,
    cx: &mut App,
) {
    window.paint_quad(quad(
        bounds,
        px(11.5),
        ink.label,
        px(2.),
        ink.label_text,
        BorderStyle::Solid,
    ));
    let line = cache.pin_line(number, ink.label_text, window);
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
            self.session.surface_input(self.dock, "text", json!({"text":text}));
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
    #[gpui::test]
    fn canvas_drag_and_release_outside_the_preview(cx: &mut gpui::TestAppContext) {
        use gpui::{Modifiers, MouseButton};
        let session = super::super::get(86001, "drag").unwrap();
        session.shown.store(true, super::Relaxed);
        let (_, cx) = cx.add_window_view(|_, cx| super::Surface::new(session.clone(), false, cx));
        let inside = point(px(40.), px(60.));
        let outside = point(px(-25.), px(75.));
        let mods = Modifiers::default();
        for button in [MouseButton::Left, MouseButton::Middle, MouseButton::Right] {
            cx.simulate_mouse_move(inside, None, mods);
            session.inputs.lock().unwrap().clear();
            cx.simulate_mouse_down(inside, button, mods);
            cx.simulate_mouse_move(outside, button, mods);
            cx.simulate_mouse_up(outside, button, mods);
            cx.simulate_mouse_move(inside, None, mods);
            let events = std::mem::take(&mut *session.inputs.lock().unwrap());
            let actions: Vec<_> = events.iter()
                .filter(|(method, _)| method == "pointer")
                .map(|(_, p)| p["kind"].as_str().unwrap()).collect();
            assert_eq!(actions, ["down", "move", "up", "leave", "move"], "{button:?} {events:?}");
            assert!(events[1].1["x"].as_f64().unwrap() < 0.);
            cx.simulate_mouse_up(outside, button, mods);
            assert!(session.inputs.lock().unwrap().is_empty(), "unrelated release");
        }
        super::super::release(&session);
    }

    #[gpui::test]
    fn a_lost_context_menu_release_does_not_capture_the_next_hover(cx: &mut gpui::TestAppContext) {
        use gpui::{Modifiers, MouseButton};
        let session = super::super::get(86004, "lost-up").unwrap();
        session.shown.store(true, super::Relaxed);
        let (_, cx) = cx.add_window_view(|_, cx| super::Surface::new(session.clone(), false, cx));
        let inside = point(px(40.), px(60.));
        cx.simulate_mouse_down(inside, MouseButton::Right, Modifiers::default());
        cx.simulate_mouse_move(inside, None, Modifiers::default());
        cx.simulate_mouse_move(point(px(-1.), px(50.)), None, Modifiers::default());
        let events = std::mem::take(&mut *session.inputs.lock().unwrap());
        let actions: Vec<_> = events.iter().filter(|(m, _)| m == "pointer")
            .map(|(_, e)| e["kind"].as_str().unwrap()).collect();
        assert_eq!(actions, ["down", "up", "move", "leave"], "{events:?}");
        assert!(events[1].1["x"].as_f64().unwrap() < 0.);
        super::super::release(&session);
    }

    #[gpui::test]
    fn page_drag_keeps_its_owner_when_the_design_modifier_is_released(cx: &mut gpui::TestAppContext) {
        use gpui::{Modifiers, MouseButton};
        let session = super::super::get(86005, "pass-through").unwrap();
        session.shown.store(true, super::Relaxed);
        *session.state.lock().unwrap() = json!({"inspecting":true});
        let (_, cx) = cx.add_window_view(|_, cx| super::Surface::new(session.clone(), false, cx));
        let start = point(px(45.), px(45.));
        let end = point(px(90.), px(90.));
        let mut held = Modifiers::shift();
        held.platform = cfg!(target_os = "macos");
        held.control = !held.platform;
        cx.simulate_mouse_down(start, MouseButton::Left, held);
        cx.simulate_modifiers_change(Modifiers::default());
        cx.simulate_mouse_move(end, Some(MouseButton::Left), Modifiers::default());
        cx.simulate_mouse_up(end, MouseButton::Left, Modifiers::default());
        let events = std::mem::take(&mut *session.inputs.lock().unwrap());
        let down = events.iter().position(|(m, p)| m == "pointer" && p["kind"] == "down").unwrap();
        let up = events.iter().position(|(m, p)| m == "pointer" && p["kind"] == "up").unwrap();
        let release = events.iter().position(|(m, p)| m == "key" && p["key"] == "space" && p["kind"] == "up").unwrap();
        assert_eq!(events[down].1["modifiers"], json!(["shift"]));
        assert!(down < up && up < release, "{events:?}");
        assert!(session.events.1.try_recv().is_err());
        super::super::release(&session);
    }

    #[gpui::test]
    fn design_region_drag_finishes_at_the_preview_edge(cx: &mut gpui::TestAppContext) {
        use gpui::{Modifiers, MouseButton};
        let session = super::super::get(86006, "region").unwrap();
        session.shown.store(true, super::Relaxed);
        *session.state.lock().unwrap() = json!({"inspecting":true});
        let (_, cx) = cx.add_window_view(|_, cx| super::Surface::new(session.clone(), false, cx));
        let mods = Modifiers::default();
        cx.simulate_mouse_down(point(px(75.), px(40.)), MouseButton::Left, mods);
        cx.simulate_mouse_move(point(px(40.), px(80.)), Some(MouseButton::Left), mods);
        cx.simulate_mouse_up(point(px(-5.), px(100.)), MouseButton::Left, mods);
        let event = session.events.1.try_recv().expect("region event");
        assert_eq!(event["event"], "region", "{event}");
        assert_eq!(event["data"]["implicit"], true);
        assert_eq!(event["data"]["rect"]["x"], 0.);
        assert!(session.inputs.lock().unwrap().iter().all(|(_, p)| p["kind"] != "up"));
        super::super::release(&session);
    }

    #[gpui::test]
    fn typing_over_a_canvas_does_not_end_hover_or_swallow_a_pinch(cx: &mut gpui::TestAppContext) {
        use gpui::{Modifiers, PinchEvent};
        let session = super::super::get(86002, "hover").unwrap();
        session.shown.store(true, super::Relaxed);
        let (_, cx) = cx.add_window_view(|_, cx| super::Surface::new(session.clone(), false, cx));
        let position = point(px(40.), px(60.));
        cx.simulate_mouse_move(position, None, Modifiers::default());
        cx.simulate_click(position, Modifiers::default());
        session.inputs.lock().unwrap().clear();
        cx.simulate_keystrokes("right");
        cx.simulate_event(PinchEvent { position, delta: 0.25, ..Default::default() });
        let events = std::mem::take(&mut *session.inputs.lock().unwrap());
        assert!(!events.iter().any(|(_, p)| p["kind"] == "leave"), "{events:?}");
        assert!(events.iter().any(|(_, p)| p["kind"] == "wheel" && p["modifiers"] == json!(["control"])), "{events:?}");
        super::super::release(&session);
    }

    use super::{
        Badge, Highlight, Rect, RulerGuides, Viewport, contained, devtools_shortcut, drag_started,
        emulated_frame, label_bounds, left_ruler_label, page_shortcut, project, region_rect, ruler_point,
        ruler_ticks, surface_point,
    };
    use gpui::{Bounds, Keystroke, point, px, size};
    use serde_json::json;

    #[test]
    fn a_frame_made_for_the_display_is_drawn_pixel_for_pixel() {
        use gpui::{DevicePixels, Pixels};
        // An 861 x 866 CSS page in a panel 860.67 x 865.66 px across, on a 1.5x display.
        let fit = Bounds::new(point(px(828.), px(134.834)), size(px(860.667), px(865.665)));
        let drawn = super::crisp(fit, size(DevicePixels(1292), DevicePixels(1299)), 1.5);
        let device = |at: Pixels| f32::from(at) * 1.5;
        for edge in [drawn.origin.x, drawn.origin.y] {
            assert!((device(edge) - device(edge).round()).abs() < 1e-3, "{edge:?} is between device pixels");
        }
        assert!((device(drawn.size.width) - 1292.).abs() < 1e-3 && (device(drawn.size.height) - 1299.).abs() < 1e-3);
        assert!((drawn.origin.y - fit.origin.y).abs() < px(0.5));

        // The quick preview is CSS-resolution (1x): it still fills the page.
        assert_eq!(super::crisp(fit, size(DevicePixels(861), DevicePixels(866)), 1.5), fit);
    }

    #[test]
    fn devtools_shortcuts_match_native_guest_keys() {
        for key in ["f12", "ctrl-shift-i", "cmd-shift-i"] {
            assert!(devtools_shortcut(&Keystroke::parse(key).unwrap()), "{key}");
        }
        for key in ["shift-f12", "ctrl-f12", "ctrl-i", "ctrl-alt-shift-i"] {
            assert!(!devtools_shortcut(&Keystroke::parse(key).unwrap()), "{key}");
        }
        let primary = if cfg!(target_os = "macos") { "cmd" } else { "ctrl" };
        for (key, expected) in [
            ("f", Some("find")), ("shift-r", Some("hard-reload")), ("=", Some("zoom-in")),
            ("shift-=", Some("zoom-in")), ("-", Some("zoom-out")), ("0", Some("zoom-reset")),
            ("r", None), ("shift-f", None), ("alt-f", None),
        ] {
            let stroke = Keystroke::parse(&format!("{primary}-{key}")).unwrap();
            assert_eq!(page_shortcut(&stroke), expected, "{key}");
        }
        assert_eq!(page_shortcut(&Keystroke::parse("f").unwrap()), None);
    }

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
    fn responsive_landscape_ruler_and_annotation_use_the_same_css_transform() {
        let pane = Bounds::new(point(px(8.), px(30.)), size(px(484.), px(360.)));
        let viewport = Viewport { width: 920, height: 400, scale: 1. };
        let (page, zoom) = emulated_frame(pane, viewport, None);
        assert_eq!(zoom, 0.5);
        assert_eq!(page, Bounds::new(point(px(20.), px(110.)), size(px(460.), px(200.))));
        let rect = Rect { x: 100., y: 100., width: 60., height: 30. };
        let selection = project(rect, page, viewport);
        assert_eq!(selection.origin, point(px(70.), px(160.)));
        assert_eq!(selection.size, size(px(30.), px(15.)));
        assert_eq!(surface_point(selection.origin, page, viewport), point(100., 100.));
        assert!(ruler_ticks(viewport.width, page.size.width).any(|(css, x, major)| css == 100 && x + page.origin.x == selection.origin.x && major));
        assert!(ruler_ticks(viewport.height, page.size.height).any(|(css, y, major)| css == 100 && y + page.origin.y == selection.origin.y && major));
    }

    #[test]
    fn dragging_rulers_measures_css_pixels_and_leaves_simple_clicks_unclaimed() {
        let page = Bounds::new(point(px(10.), px(20.)), size(px(200.), px(100.)));
        let clip = Bounds::new(page.origin, size(px(120.), px(100.)));
        let viewport = Viewport { width: 400, height: 200, scale: 2. };
        let ruler = |position| ruler_point(position, page, clip, viewport, 0.5);
        let top = point(px(40.), px(21.));
        let left = point(px(11.), px(70.));
        let mut guides = RulerGuides::default();
        assert!(guides.begin(top, ruler(top)));
        assert_eq!(guides.end(), Some(false));
        assert!(guides.begin(top, ruler(top)));
        let down = point(top.x, px(60.));
        assert!(guides.move_to(down, ruler(down)));
        assert_eq!(guides.end(), Some(true));
        assert_eq!(guides.horizontal, Some(160.));
        assert!(guides.begin(left, ruler(left)));
        let beyond_clip = point(px(150.), left.y);
        assert!(guides.move_to(beyond_clip, ruler(beyond_clip)));
        assert_eq!(guides.end(), Some(true));
        assert!((guides.vertical.unwrap() - 480.).abs() < 0.001);
        assert!(!guides.begin(page.origin, ruler(page.origin)));
    }

    #[test]
    fn manual_emulation_keeps_its_scale_when_the_dock_reduces_available_space() {
        let pane = Bounds::new(point(px(10.), px(10.)), size(px(300.), px(360.)));
        let viewport = Viewport { width: 400, height: 200, scale: 2. };
        let (page, zoom) = emulated_frame(pane, viewport, Some(1.5));
        assert_eq!(zoom, 1.5);
        assert_eq!(page.size, size(px(600.), px(300.)));
        assert_eq!(page.origin, point(px(20.), px(40.)));
        assert_eq!(surface_point(point(px(170.), px(190.)), page, viewport), point(100., 100.));
        assert_eq!(emulated_frame(pane, viewport, None).1, 0.69);
    }

    #[test]
    fn left_ruler_labels_rotate_inside_the_band_just_above_the_major_tick() {
        let (label, svg) = left_ruler_label(100, px(50.), 0.5);
        assert_eq!(label.origin.x, px(2.));
        assert_eq!(label.right(), px(5.5)); // The 12 CSS px band is 6 logical px at this zoom.
        assert_eq!(label.bottom(), px(49.));
        assert!(svg.contains("translate(0 15) rotate(-90)"));

        let (wide_label, _) = left_ruler_label(4000, px(2000.), 0.5);
        assert_eq!(wide_label.size.width, label.size.width);
        assert_eq!(wide_label.size.height, px(10.));
    }

    #[test]
    fn inspector_label_flips_below_and_clamps_to_page_edge() {
        let page = Bounds::new(point(px(10.), px(20.)), size(px(100.), px(100.)));
        let target = Bounds::new(point(px(100.), px(22.)), size(px(8.), px(16.)));
        assert_eq!(
            label_bounds(target, page, px(28.)).origin,
            point(px(64.), px(42.))
        );
        let target = Bounds::new(point(px(28.), px(80.)), size(px(40.), px(30.)));
        assert_eq!(
            label_bounds(target, page, px(28.)).origin,
            point(px(24.), px(57.))
        );
        let target = Bounds::new(point(px(12.), px(80.)), size(px(20.), px(30.)));
        assert_eq!(
            label_bounds(target, page, px(28.)).origin,
            point(px(10.), px(57.))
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

    #[test]
    fn clipboard_shortcuts_match_platform_conventions() {
        let stroke = |key: &str, control: bool, shift: bool, alt: bool, platform: bool| gpui::Keystroke {
            modifiers: gpui::Modifiers {
                control,
                alt,
                shift,
                platform,
                function: false,
            },
            key: key.to_owned(),
            ..Default::default()
        };
        let primary_ctrl = !cfg!(target_os = "macos");
        let primary_cmd = cfg!(target_os = "macos");
        assert_eq!(
            super::clipboard_action(&stroke("c", primary_ctrl, false, false, primary_cmd)),
            Some(super::ClipboardAction::Copy)
        );
        assert_eq!(
            super::clipboard_action(&stroke("x", primary_ctrl, false, false, primary_cmd)),
            Some(super::ClipboardAction::Cut)
        );
        assert_eq!(
            super::clipboard_action(&stroke("v", primary_ctrl, false, false, primary_cmd)),
            Some(super::ClipboardAction::Paste)
        );
        assert_eq!(
            super::clipboard_action(&stroke("v", primary_ctrl, true, false, primary_cmd)),
            Some(super::ClipboardAction::Paste)
        );
        assert_eq!(
            super::clipboard_action(&stroke("a", primary_ctrl, false, false, primary_cmd)),
            Some(super::ClipboardAction::SelectAll)
        );
        assert_eq!(
            super::clipboard_action(&stroke("a", primary_ctrl, true, false, primary_cmd)),
            None
        );
        #[cfg(not(target_os = "macos"))]
        {
            assert_eq!(
                super::clipboard_action(&stroke("insert", false, true, false, false)),
                Some(super::ClipboardAction::Paste)
            );
            assert_eq!(
                super::clipboard_action(&stroke("insert", true, false, false, false)),
                Some(super::ClipboardAction::Copy)
            );
            assert_eq!(
                super::clipboard_action(&stroke("delete", false, true, false, false)),
                Some(super::ClipboardAction::Cut)
            );
        }
    }
}
