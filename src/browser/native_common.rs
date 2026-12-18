//! Shared platform-independent helpers used by Kavex's native browser engines
//! (Windows WebView2, macOS WKWebView, and Linux CEF).

#![allow(dead_code)]

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering::Relaxed};

use serde_json::{Value, json};

use super::Viewport;

pub(crate) const READ_PAGE_JS: &str = include_str!("read_page.js");

/// Regions have no DOM node to follow. Use the scroll position at capture
/// time, not the one at which the author finishes typing a comment.
pub(super) fn annotation_entries(
    pins: &[Value], selected: &[Value], origins: &HashMap<String, Value>,
) -> Value {
    let mut entries = json!({ "pins": pins, "selected": selected });
    for field in ["pins", "selected"] {
        for item in entries[field].as_array_mut().unwrap() {
            if (item["kind"] == "region" || item["selector"] == "" && !item["selectionId"].is_string())
                && let Some(origin) = rect_key(&item["rect"]).and_then(|key| origins.get(&key))
            {
                item["origin"] = origin.clone();
            }
        }
    }
    entries
}

pub(super) fn next_pin_number(pins: &[Value]) -> u64 {
    pins.iter().filter_map(|pin| pin["number"].as_u64()).max().unwrap_or(0).saturating_add(1)
}

// Both Chromium guests use the DevTools input protocol. These bits differ
// from CEF's event flags and Win32's virtual key flags.
pub(super) fn cdp_modifier_mask(mods: Option<&Value>) -> i32 {
    let mut mask = 0;
    if let Some(arr) = mods.and_then(Value::as_array) {
        for m in arr.iter().filter_map(Value::as_str) {
            match m.to_ascii_lowercase().as_str() {
                "alt" => mask |= 1,
                "control" | "ctrl" => mask |= 2,
                "meta" => mask |= 4,
                "shift" => mask |= 8,
                _ => {}
            }
        }
    }
    mask
}

// Chromium expects Windows virtual keys on both platforms. CEF also needs
// the original XKB keycode to distinguish the physical key on Linux.
pub(super) fn chromium_virtual_key(key: &str) -> (i32, Option<u16>) {
    match key.to_ascii_lowercase().as_str() {
        "backspace" => (0x08, None),
        "tab" => (0x09, Some(0x09)),
        "enter" | "return" => (0x0D, Some(0x0D)),
        "shift" => (0x10, None),
        "control" => (0x11, None),
        "alt" => (0x12, None),
        "meta" => (0x5B, None),
        "escape" | "esc" => (0x1B, None),
        "space" | " " => (0x20, Some(0x20)),
        "pageup" => (0x21, None),
        "pagedown" => (0x22, None),
        "end" => (0x23, None),
        "home" => (0x24, None),
        "left" | "arrowleft" => (0x25, None),
        "up" | "arrowup" => (0x26, None),
        "right" | "arrowright" => (0x27, None),
        "down" | "arrowdown" => (0x28, None),
        "insert" => (0x2D, None),
        "delete" => (0x2E, None),
        "f1" => (0x70, None),
        "f2" => (0x71, None),
        "f3" => (0x72, None),
        "f4" => (0x73, None),
        "f5" => (0x74, None),
        "f6" => (0x75, None),
        "f7" => (0x76, None),
        "f8" => (0x77, None),
        "f9" => (0x78, None),
        "f10" => (0x79, None),
        "f11" => (0x7A, None),
        "f12" => (0x7B, None),
        s if s.len() == 1 => {
            let b = s.as_bytes()[0];
            let vk = match b {
                b'a'..=b'z' | b'0'..=b'9' => b.to_ascii_uppercase() as i32,
                b';' | b':' => 0xBA,
                b'=' | b'+' => 0xBB,
                b',' | b'<' => 0xBC,
                b'-' | b'_' => 0xBD,
                b'.' | b'>' => 0xBE,
                b'/' | b'?' => 0xBF,
                96 | b'~' => 0xC0,
                b'[' | b'{' => 0xDB,
                b'\\' | b'|' => 0xDC,
                b']' | b'}' => 0xDD,
                b'\'' | b'"' => 0xDE,
                _ => b")!@#$%^&*(".iter().position(|key| *key == b)
                    .map_or(0, |i| 0x30 + i as i32),
            };
            (vk, Some(b as u16))
        }
        _ => (0, None),
    }
}

/// WebView2 and CEF take whole wheel units. Carry the remainder separately
/// for each surface and axis so slow or diagonal trackpad motion isn't lost.
#[derive(Default)]
pub(super) struct WheelRemainder(f32, f32);

impl WheelRemainder {
    pub(super) fn accumulate(&mut self, x: f32, y: f32) -> (i32, i32) {
        let next = |value: f32, remainder: &mut f32| {
            let total = value + *remainder;
            // Rounding 0.5 leaves -0.5, which rounds back to -1 on an idle
            // axis and makes diagonal gestures oscillate after stopping.
            let whole = total.trunc();
            *remainder = total - whole;
            whole as i32
        };
        (next(x, &mut self.0), next(y, &mut self.1))
    }
}

#[test]
fn high_resolution_scroll_preserves_two_axes_and_direction_changes() {
    let mut wheel = WheelRemainder::default();
    let mut sum = (0, 0);
    for _ in 0..80 {
        let (x, y) = wheel.accumulate(0.125, -0.25);
        sum.0 += x;
        sum.1 += y;
    }
    assert_eq!(sum, (10, -20));
    assert_eq!(wheel.accumulate(0.2, -0.2), (0, 0));
    assert_eq!(wheel.accumulate(-0.2, 0.2), (0, 0));
    assert_eq!(wheel.accumulate(0.5, -0.5), (0, 0));
    assert_eq!(wheel.accumulate(0., 0.), (0, 0));
    assert_eq!(wheel.accumulate(0.5, -0.5), (1, -1));
}

// The editor distinguishes adding (Option/Alt) from toggling (Shift).
pub(super) fn pick_modifiers(names: &Value) -> Value {
    if names.is_object() {
        return names.clone();
    }
    let held = |name: &str| names.as_array().is_some_and(|keys| keys.iter().any(|key| key == name));
    json!({
        "shift": held("shift"), "alt": held("alt"),
        "control": held("control"), "meta": held("meta"),
    })
}

/// An Up/Down walk changes the target at the current pointer position.
/// Preserve that target during a click, including small hand movement.
#[derive(Default)]
pub(super) struct InspectorPointer {
    pub point: Option<(f64, f64)>,
    pub walked: bool,
    press: Option<(f64, f64, Value)>,
}

impl InspectorPointer {
    pub fn moved(&mut self, x: f64, y: f64) -> bool {
        if let Some((px, py, _)) = self.press {
            if (x - px).hypot(y - py) <= 5.0 {
                return false;
            }
            self.press = None;
        }
        self.point = Some((x, y));
        self.walked = false;
        true
    }

    pub fn down(&mut self, x: f64, y: f64, modifiers: Value) {
        if self.point != Some((x, y)) {
            self.walked = false;
        }
        self.press = Some((x, y, modifiers));
    }

    pub fn up(&mut self, x: f64, y: f64) -> Option<(f64, f64, Value)> {
        let (px, py, modifiers) = self.press.take()?;
        ((x - px).hypot(y - py) <= 5.0).then_some((px, py, modifiers))
    }
}

#[test]
fn annotation_click_requires_a_matching_press_and_preserves_the_walked_target() {
    let mut pointer = InspectorPointer::default();
    assert!(pointer.up(4., 4.).is_none());
    assert!(pointer.moved(4., 4.));
    pointer.walked = true;
    pointer.down(4., 4., json!(["alt"]));
    assert!(!pointer.moved(5., 5.));
    assert!(pointer.walked);
    let (_, _, mods) = pointer.up(5., 5.).unwrap();
    assert_eq!(pick_modifiers(&mods)["alt"], true);
    assert_eq!(pick_modifiers(&mods)["shift"], false);
    assert!(pointer.up(4., 4.).is_none());
    pointer.down(4., 4., json!([]));
    assert!(pointer.moved(20., 4.));
    assert!(pointer.up(4., 4.).is_none(), "dragging back to the start is not a click");
}

/// Selects all text inside the focused `<input>`, `<textarea>`, `contenteditable`
/// region (piercing Shadow DOM and same-origin iframes), or the active document.
pub(crate) const SELECT_ALL_JS: &str = r#"(() => {
  let doc = document, win = window, el = doc.activeElement;
  while (el) {
    if (el.shadowRoot && el.shadowRoot.activeElement) {
      el = el.shadowRoot.activeElement;
      continue;
    }
    if (el.tagName === 'IFRAME') {
      try {
        if (el.contentDocument && el.contentDocument.activeElement) {
          doc = el.contentDocument;
          win = el.contentWindow || win;
          el = doc.activeElement;
          continue;
        }
      } catch {}
    }
    break;
  }
  if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA')) {
    if (typeof el.select === 'function') {
      try {
        el.select();
        return true;
      } catch {}
    }
    if (typeof el.setSelectionRange === 'function') {
      try {
        el.setSelectionRange(0, String(el.value || '').length);
        return true;
      } catch {}
    }
  }
  if (el && el.isContentEditable) {
    try {
      const sel = win.getSelection && win.getSelection();
      if (sel) {
        const range = doc.createRange();
        range.selectNodeContents(el);
        sel.removeAllRanges();
        sel.addRange(range);
        return true;
      }
    } catch {}
  }
  try {
    if (doc.execCommand('selectAll')) return true;
  } catch {}
  try {
    const sel = win.getSelection && win.getSelection();
    if (sel && doc.body) {
      const range = doc.createRange();
      range.selectNodeContents(doc.body);
      sel.removeAllRanges();
      sel.addRange(range);
      return true;
    }
  } catch {}
  return false;
})()"#;
pub(crate) const MAX_RECORDS: usize = 150;
pub(crate) const MAX_ANNOTATIONS: usize = 64;
pub(crate) const LOCAL_ERROR: &str =
    "Browser agent actions are limited to visible loopback pages and localhost previews opened by this terminal.";

pub(crate) const STYLE_FIELDS: &[&str] = &[
    "display",
    "position",
    "color",
    "background-color",
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "text-align",
    "padding",
    "margin",
    "border-radius",
    "outline-color",
    "outline-style",
    "outline-width",
    "outline-offset",
];

// Cursor code indices packed into Session::native_cursor (AtomicU8).
pub(super) const CURSOR_DEFAULT: u8 = 0;
pub(super) const CURSOR_IBEAM: u8 = 1;
pub(super) const CURSOR_HAND: u8 = 2;
pub(super) const CURSOR_CROSSHAIR: u8 = 3;
pub(super) const CURSOR_EW: u8 = 4;
pub(super) const CURSOR_NS: u8 = 5;
pub(super) const CURSOR_NWSE: u8 = 6;
pub(super) const CURSOR_NESW: u8 = 7;
pub(super) const CURSOR_MOVE: u8 = 8;
pub(super) const CURSOR_NOT_ALLOWED: u8 = 9;
pub(super) const CURSOR_WAIT: u8 = 10;

pub(super) fn cursor_style_from_code(code: u8) -> gpui::CursorStyle {
    use gpui::CursorStyle;
    match code {
        CURSOR_IBEAM => CursorStyle::IBeam,
        CURSOR_HAND => CursorStyle::PointingHand,
        CURSOR_CROSSHAIR => CursorStyle::Crosshair,
        CURSOR_EW => CursorStyle::ResizeLeftRight,
        CURSOR_NS => CursorStyle::ResizeUpDown,
        CURSOR_NWSE => CursorStyle::ResizeUpLeftDownRight,
        CURSOR_NESW => CursorStyle::ResizeUpRightDownLeft,
        CURSOR_MOVE => CursorStyle::OpenHand,
        CURSOR_NOT_ALLOWED => CursorStyle::OperationNotAllowed,
        _ => CursorStyle::Arrow,
    }
}

static NEXT_EVIDENCE_ID: AtomicU64 = AtomicU64::new(1);

pub(crate) fn next_evidence_filename() -> String {
    let seq = NEXT_EVIDENCE_ID.fetch_add(1, Relaxed);
    let pid = std::process::id();
    format!("shot-{pid}-{seq}.png")
}

#[derive(Clone)]
pub(crate) struct CapturedSurface {
    pub(crate) fit_phys: (i32, i32, i32, i32),
    pub(crate) clip_phys: (i32, i32, i32, i32),
    pub(crate) png: Vec<u8>,
}

/// Alpha-composite captured native backdrop surfaces underneath a GPUI
/// premultiplied RGBA screenshot (used by `kavex shot` on Windows & macOS).
pub(crate) fn composite_surfaces(
    mut gpui_image: image::RgbaImage,
    surfaces: Vec<CapturedSurface>,
) -> image::RgbaImage {
    let img_w = gpui_image.width() as i32;
    let img_h = gpui_image.height() as i32;
    for surf in surfaces {
        let Ok(decoded) =
            image::load_from_memory_with_format(&surf.png, image::ImageFormat::Png)
        else {
            continue;
        };
        let (fit_x, fit_y, fit_w, fit_h) = surf.fit_phys;
        if fit_w <= 0 || fit_h <= 0 || decoded.width() == 0 || decoded.height() == 0 {
            continue;
        }
        let near_1to1 = (decoded.width() as i32 - fit_w).abs() <= 2
            && (decoded.height() as i32 - fit_h).abs() <= 2;
        let wv_rgba = if near_1to1 {
            decoded.to_rgba8()
        } else {
            image::imageops::resize(
                &decoded.to_rgba8(),
                fit_w as u32,
                fit_h as u32,
                image::imageops::FilterType::Triangle,
            )
        };
        let wv_max_x = wv_rgba.width().saturating_sub(1);
        let wv_max_y = wv_rgba.height().saturating_sub(1);
        let (clip_l, clip_t, clip_r, clip_b) = surf.clip_phys;
        let x0 = clip_l.max(fit_x).max(0);
        let y0 = clip_t.max(fit_y).max(0);
        let x1 = clip_r.min(fit_x + fit_w).min(img_w);
        let y1 = clip_b.min(fit_y + fit_h).min(img_h);
        for py in y0..y1 {
            let sy = ((py - fit_y) as u32).min(wv_max_y);
            for px in x0..x1 {
                let sx = ((px - fit_x) as u32).min(wv_max_x);
                let gp = gpui_image.get_pixel_mut(px as u32, py as u32);
                let a = gp[3] as u32;
                if a == 255 {
                    continue;
                }
                let wv = wv_rgba.get_pixel(sx, sy);
                if a == 0 {
                    gp[0] = wv[0];
                    gp[1] = wv[1];
                    gp[2] = wv[2];
                    gp[3] = 255;
                } else {
                    let inv = 255 - a;
                    gp[0] = (gp[0] as u32 + (wv[0] as u32 * inv + 127) / 255).min(255) as u8;
                    gp[1] = (gp[1] as u32 + (wv[1] as u32 * inv + 127) / 255).min(255) as u8;
                    gp[2] = (gp[2] as u32 + (wv[2] as u32 * inv + 127) / 255).min(255) as u8;
                    gp[3] = 255;
                }
            }
        }
    }
    gpui_image
}

/// Crop a full-viewport PNG (possibly HiDPI) to a CSS rectangle. When
/// `target_css_size` is true, resizes the cropped PNG to CSS pixel dimensions
/// (used on macOS/Linux where CSS evidence dimensions are verified).
pub(crate) fn crop_png_to_css_rect(
    full_png: &[u8],
    vp: Viewport,
    clip: (f64, f64, f64, f64),
    scale_to_css: bool,
) -> Result<(Vec<u8>, u32, u32), String> {
    let decoded = image::load_from_memory_with_format(full_png, image::ImageFormat::Png)
        .map_err(|e| format!("decode screenshot png: {e}"))?;
    let rgba = decoded.to_rgba8();
    let img_w = rgba.width();
    let img_h = rgba.height();
    if img_w == 0 || img_h == 0 {
        return Err("screenshot image is empty".into());
    }
    let sx = img_w as f64 / vp.width.max(1) as f64;
    let sy = img_h as f64 / vp.height.max(1) as f64;
    let (left, top, width, height) = clip;
    let x0 = (left * sx).floor().clamp(0.0, img_w.saturating_sub(1) as f64) as u32;
    let y0 = (top * sy).floor().clamp(0.0, img_h.saturating_sub(1) as f64) as u32;
    let x1 = ((left + width) * sx).ceil().clamp((x0 + 1) as f64, img_w as f64) as u32;
    let y1 = ((top + height) * sy).ceil().clamp((y0 + 1) as f64, img_h as f64) as u32;
    let crop_w = x1 - x0;
    let crop_h = y1 - y0;
    let cropped = image::imageops::crop_imm(&rgba, x0, y0, crop_w, crop_h).to_image();
    let final_img = if scale_to_css {
        let css_w = width.round().max(1.0) as u32;
        let css_h = height.round().max(1.0) as u32;
        if css_w != crop_w || css_h != crop_h {
            image::imageops::resize(
                &cropped,
                css_w,
                css_h,
                image::imageops::FilterType::Triangle,
            )
        } else {
            cropped
        }
    } else {
        cropped
    };
    encode_rgba_png(&final_img)
}

/// Crop a live BGRA framebuffer directly to a CSS rectangle and encode as PNG
/// without disturbing the live compositor or viewport.
pub(crate) fn crop_bgra_to_css_rect(
    bgra: &[u8],
    img_w: u32,
    img_h: u32,
    vp: Viewport,
    clip: Option<(f64, f64, f64, f64)>,
    scale_to_css: bool,
) -> Result<(Vec<u8>, u32, u32), String> {
    if img_w == 0 || img_h == 0 || bgra.len() < (img_w as usize) * (img_h as usize) * 4 {
        return Err("framebuffer is empty".into());
    }
    let sx = img_w as f64 / vp.width.max(1) as f64;
    let sy = img_h as f64 / vp.height.max(1) as f64;
    let (x0, y0, crop_w, crop_h, css_w, css_h) = match clip {
        Some((left, top, width, height)) => {
            let x0 = (left * sx).floor().clamp(0.0, img_w.saturating_sub(1) as f64) as u32;
            let y0 = (top * sy).floor().clamp(0.0, img_h.saturating_sub(1) as f64) as u32;
            let x1 = ((left + width) * sx)
                .ceil()
                .clamp((x0 + 1) as f64, img_w as f64) as u32;
            let y1 = ((top + height) * sy)
                .ceil()
                .clamp((y0 + 1) as f64, img_h as f64) as u32;
            (
                x0,
                y0,
                x1 - x0,
                y1 - y0,
                width.round().max(1.0) as u32,
                height.round().max(1.0) as u32,
            )
        }
        None => (0, 0, img_w, img_h, vp.width.max(1), vp.height.max(1)),
    };
    let mut rgba_bytes = vec![0u8; (crop_w as usize) * (crop_h as usize) * 4];
    let src_stride = (img_w as usize) * 4;
    for row in 0..(crop_h as usize) {
        let src_row = (y0 as usize + row) * src_stride + (x0 as usize) * 4;
        let dst_row = row * (crop_w as usize) * 4;
        for col in 0..(crop_w as usize) {
            let s = src_row + col * 4;
            let d = dst_row + col * 4;
            rgba_bytes[d] = bgra[s + 2];
            rgba_bytes[d + 1] = bgra[s + 1];
            rgba_bytes[d + 2] = bgra[s];
            rgba_bytes[d + 3] = 255;
        }
    }
    let img = image::RgbaImage::from_raw(crop_w, crop_h, rgba_bytes)
        .ok_or_else(|| "failed to assemble cropped RGBA image".to_owned())?;
    let final_img = if scale_to_css && (css_w != crop_w || css_h != crop_h) {
        image::imageops::resize(&img, css_w, css_h, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    encode_rgba_png(&final_img)
}

pub(crate) fn encode_rgba_png(img: &image::RgbaImage) -> Result<(Vec<u8>, u32, u32), String> {
    let w = img.width();
    let h = img.height();
    let mut out = Vec::new();
    {
        let mut enc = png::Encoder::new(&mut out, w, h);
        enc.set_color(png::ColorType::Rgba);
        enc.set_depth(png::BitDepth::Eight);
        enc.set_compression(png::Compression::Fast);
        enc.write_header()
            .map_err(|e| format!("png header: {e}"))?
            .write_image_data(img.as_raw())
            .map_err(|e| format!("png encode: {e}"))?;
    }
    Ok((out, w, h))
}

pub(crate) async fn crop_and_save_png(
    full_png: Vec<u8>,
    vp: Viewport,
    clip: Option<(f64, f64, f64, f64)>,
    scale_to_css: bool,
    evidence_dir: PathBuf,
    file_name: String,
) -> Result<(PathBuf, u32, u32), String> {
    let (tx, rx) = async_channel::bounded(1);
    std::thread::spawn(move || {
        let res = (|| -> Result<(PathBuf, u32, u32), String> {
            let (bytes, w, h) = match clip {
                Some(rect) => crop_png_to_css_rect(&full_png, vp, rect, scale_to_css)?,
                None => {
                    if scale_to_css {
                        crop_png_to_css_rect(
                            &full_png,
                            vp,
                            (0.0, 0.0, vp.width as f64, vp.height as f64),
                            true,
                        )?
                    } else {
                        let (w, h) = png_dimensions(&full_png).unwrap_or((vp.width, vp.height));
                        (full_png, w, h)
                    }
                }
            };
            std::fs::create_dir_all(&evidence_dir).map_err(|e| format!("evidence dir: {e}"))?;
            let path = evidence_dir.join(file_name);
            std::fs::write(&path, &bytes).map_err(|e| format!("write screenshot: {e}"))?;
            Ok((path, w, h))
        })();
        let _ = tx.try_send(res);
    });
    rx.recv()
        .await
        .map_err(|_| "screenshot crop worker cancelled".to_owned())?
}

pub(crate) fn normalize_url(input: &str) -> Result<String, String> {
    if input.len() > 8192 {
        return Err("A valid browser URL is required.".into());
    }
    let trimmed = input.trim();
    if trimmed.is_empty() || trimmed == "about:blank" {
        return Ok("about:blank".to_owned());
    }
    let has_scheme = trimmed.find(':').is_some_and(|i| {
        let prefix = &trimmed[..i];
        let rest = &trimmed[i + 1..];
        !prefix.is_empty()
            && prefix.as_bytes()[0].is_ascii_alphabetic()
            && prefix
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'.' | b'-'))
            && !(rest.starts_with(|c: char| c.is_ascii_digit())
                && !rest.starts_with("//"))
    });
    let lower = trimmed.to_ascii_lowercase();
    let is_local = lower.starts_with("localhost")
        || lower.starts_with("127.")
        || lower.starts_with("[::1]");
    let candidate = if has_scheme {
        trimmed.to_owned()
    } else if is_local {
        format!("http://{trimmed}")
    } else {
        format!("https://{trimmed}")
    };
    let Some((scheme, rest)) = candidate.split_once("://") else {
        return Err("Enter a valid HTTP or HTTPS URL.".into());
    };
    if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
        return Err("Enter a valid HTTP or HTTPS URL.".into());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains(['@', '\\']) {
        return Err("Enter a valid HTTP or HTTPS URL.".into());
    }
    Ok(candidate)
}

pub(crate) fn origin_rect(rect: &Value, vp: Viewport) -> Result<(f64, f64, f64, f64), String> {
    let x = rect["x"].as_f64().ok_or("Invalid screenshot x")?;
    let y = rect["y"].as_f64().ok_or("Invalid screenshot y")?;
    let w = rect["width"].as_f64().ok_or("Invalid screenshot width")?;
    let h = rect["height"].as_f64().ok_or("Invalid screenshot height")?;
    if ![x, y, w, h].iter().all(|v| v.is_finite()) {
        return Err("Non-finite screenshot rect".into());
    }
    let left = x.floor().max(0.0);
    let top = y.floor().max(0.0);
    let right = (x + w).ceil().min(vp.width as f64);
    let bottom = (y + h).ceil().min(vp.height as f64);
    if right <= left || bottom <= top {
        return Err("The screenshot rectangle is outside the page viewport.".into());
    }
    Ok((left, top, right - left, bottom - top))
}

pub(crate) fn rect_key(rect: &Value) -> Option<String> {
    let vals = [
        rect["x"].as_f64()?,
        rect["y"].as_f64()?,
        rect["width"].as_f64()?,
        rect["height"].as_f64()?,
    ];
    if vals.iter().all(|v| v.is_finite()) && vals[2] > 0.0 && vals[3] > 0.0 {
        Some(json!(vals).to_string())
    } else {
        None
    }
}

pub(crate) fn png_dimensions(bytes: &[u8]) -> Option<(u32, u32)> {
    if bytes.len() < 24 || &bytes[0..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let w = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let h = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    Some((w, h))
}

/// The color scheme chosen for a page's host: `schemes` is `{host: "light" | "dark"}`, with
/// each host as `new URL(url).host` writes it. Any other page follows the system.
pub(super) fn scheme_for(schemes: &Value, url: &str) -> &'static str {
    let host = url.split_once("://").and_then(|(scheme, rest)| {
        let authority = rest.split(['/', '?', '#']).next()?.rsplit('@').next()?.to_ascii_lowercase();
        let port = if scheme == "https" { ":443" } else { ":80" };
        Some(authority.strip_suffix(port).map(str::to_owned).unwrap_or(authority))
    });
    match host.and_then(|host| schemes[host].as_str()) {
        Some("light") => "light",
        Some("dark") => "dark",
        _ => "system",
    }
}

/// CDP `Emulation.setEmulatedMedia` parameters; an empty value follows the system again.
#[cfg(any(target_os = "windows", target_os = "linux"))]
pub(super) fn scheme_media(scheme: &str) -> Value {
    let value = if scheme == "system" { "" } else { scheme };
    json!({ "features": [{ "name": "prefers-color-scheme", "value": value }] })
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn crop_bgra_converts_channels_and_maps_hidpi() {
        let mut bgra = vec![0u8; 300 * 150 * 4];
        for y in 30..60 {
            for x in 15..75 {
                let i = (y * 300 + x) * 4;
                bgra[i] = 10; // B
                bgra[i + 1] = 200; // G
                bgra[i + 2] = 240; // R
                bgra[i + 3] = 255; // A
            }
        }
        let vp = Viewport {
            width: 200,
            height: 100,
            scale: 1.5,
        };
        let (png_bytes, w, h) =
            crop_bgra_to_css_rect(&bgra, 300, 150, vp, Some((10.0, 20.0, 40.0, 20.0)), true)
                .unwrap();
        assert_eq!((w, h), (40, 20));
        let decoded = image::load_from_memory(&png_bytes).unwrap().to_rgba8();
        assert_eq!(*decoded.get_pixel(20, 10), image::Rgba([240, 200, 10, 255]));
    }
}
